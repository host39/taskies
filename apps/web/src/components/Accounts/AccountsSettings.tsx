import type { Account, AccountKind } from "@taskies/wasm";
import { AddAccount } from "@web/components/Accounts/AddAccount";
import { Calendars } from "@web/components/Accounts/Calendars";
import { Encryption } from "@web/components/Accounts/Encryption";
import { Password } from "@web/components/Accounts/Password";
import { RenameDialog } from "@web/components/Accounts/RenameDialog";
import { ServerBackups } from "@web/components/Accounts/ServerBackups";
import { TaskiesSignIn } from "@web/components/Accounts/TaskiesSignIn";
import { TwoStep } from "@web/components/Accounts/TwoStep";
import { Dialog } from "@web/components/Dialog/Dialog";
import {
  PrefBlock,
  PrefButton,
  PrefChoice,
  PrefGroup,
  PrefItem,
  Prefs,
} from "@web/components/Settings/Pref";
import { useUi } from "@web/components/Shell/ui";
import { signOut, wipe } from "@web/sync/auth";
import { connect as connectEtesync } from "@web/sync/etesync";
import { STATUS_LABEL, useProjectAccounts, useSync, useSyncState } from "@web/sync/hooks";
import { autoUnlock } from "@web/sync/signin";
import type { AccountStatus } from "@web/sync/types";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { type FormEvent, useId, useState } from "react";
import {
  LuFolderPlus,
  LuHardDrive,
  LuLogIn,
  LuLogOut,
  LuPencil,
  LuPlus,
  LuRefreshCw,
  LuTags,
  LuTrash2,
} from "react-icons/lu";

const KIND_LABEL: Record<AccountKind, string> = {
  taskies: "Taskies",
  caldav: "CalDAV",
  webdav: "WebDAV",
  etesync: "EteSync",
};

/**
 * Settings, "Accounts" (`docs/sync.md`): the sync accounts with their status, "Sync now",
 * sign-in, sign-out and removal, two-step sign-in of Taskies accounts; adding Taskies, CalDAV, WebDAV and EteSync accounts; and which account new
 * projects and the shared data (labels, filters, settings) go to.
 */
export function AccountsSettings() {
  const sync = useSync();
  const { accounts, status } = useSyncState();
  const workspace = useWorkspace();
  const { settings } = useWorkspaceState();
  const { run } = useUi();
  const [adding, setAdding] = useState<AccountKind | null>(null);
  const row = settings.find((item) => item.id === "settings");
  // New projects may go to CalDAV accounts too (a new task list); shared data only to Taskies
  // and WebDAV accounts.
  const targets = useProjectAccounts();
  const homes = sync?.homeAccounts() ?? [];
  const local = { value: "", label: "This device only" };
  const name = (list: Account[], id: string | undefined) =>
    list.find((account) => account.id === id)?.name ?? local.label;

  return (
    <Prefs>
      {accounts.length === 0 && !adding && (
        <PrefGroup label="Accounts">
          <PrefItem
            icon={<LuHardDrive aria-hidden size={24} />}
            title="No accounts yet"
            summary="Everything stays on this device."
          />
        </PrefGroup>
      )}
      {accounts.length > 0 && sync && (
        <PrefGroup label="Sync">
          <PrefButton
            icon={<LuRefreshCw aria-hidden size={24} />}
            title="Sync now"
            summary="Every account"
            onClick={() => sync.runAll(true)}
          />
        </PrefGroup>
      )}
      {accounts.map((account) => (
        <AccountGroups key={account.id} account={account} status={status[account.id]} />
      ))}
      {sync && (
        <PrefGroup title="Add an account">
          {adding ? (
            <PrefBlock>
              <AddAccount kind={adding} onDone={() => setAdding(null)} />
            </PrefBlock>
          ) : (
            <>
              <PrefButton
                icon={<LuPlus aria-hidden size={24} />}
                tone="accent"
                title="Add Taskies server"
                summary="Sync with your own Taskies server"
                onClick={() => setAdding("taskies")}
              />
              <PrefButton
                icon={<LuPlus aria-hidden size={24} />}
                tone="accent"
                title="Add CalDAV account"
                summary="Nextcloud, Radicale, Fastmail and more"
                onClick={() => setAdding("caldav")}
              />
              <PrefButton
                icon={<LuPlus aria-hidden size={24} />}
                tone="accent"
                title="Add WebDAV folder"
                summary="Nextcloud Files, ownCloud, any WebDAV server"
                onClick={() => setAdding("webdav")}
              />
              <PrefButton
                icon={<LuPlus aria-hidden size={24} />}
                tone="accent"
                title="Add EteSync account"
                summary="End-to-end encrypted task lists"
                onClick={() => setAdding("etesync")}
              />
            </>
          )}
        </PrefGroup>
      )}
      {targets.length > 0 && (
        <PrefGroup title="Where data goes">
          <PrefChoice
            icon={<LuFolderPlus aria-hidden size={24} />}
            title="New projects go to"
            value={row?.defaultAccount ?? ""}
            choices={[
              local,
              ...targets.map((account) => ({ value: account.id, label: account.name })),
            ]}
            summary={name(targets, row?.defaultAccount)}
            onChange={(next) => run(() => workspace.setDefaultAccount(next || undefined))}
          />
          {homes.length > 0 && (
            <PrefChoice
              icon={<LuTags aria-hidden size={24} />}
              title="Labels, filters and settings sync with"
              value={row?.homeAccount ?? ""}
              choices={[
                local,
                ...homes.map((account) => ({ value: account.id, label: account.name })),
              ]}
              summary={name(homes, row?.homeAccount)}
              onChange={(next) => run(() => workspace.setHomeAccount(next || undefined))}
            />
          )}
        </PrefGroup>
      )}
      <p className="pref-note -mt-4">
        Sync projects with a Taskies server, a CalDAV server or a WebDAV folder. The Inbox and
        projects without an account stay on this device. This browser has no keychain: sign-in
        tokens and app passwords are kept in its storage for this site.
      </p>
    </Prefs>
  );
}

/** One account: its status and actions, then its encryption or its task lists. */
function AccountGroups({ account, status }: { account: Account; status?: AccountStatus }) {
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
    <div className="flex flex-col gap-3">
      <PrefGroup title={account.name}>
        <PrefItem
          icon={<span className="sync-dot size-2.5" data-status={current} aria-hidden />}
          title={<StatusText status={status} />}
          summary={<AccountText account={account} status={status} />}
        />
        <PrefButton
          icon={<LuRefreshCw aria-hidden size={24} />}
          title="Sync now"
          onClick={() => run(async () => sync?.run(account.id, true))}
        />
        {signedIn ? (
          <PrefButton
            icon={<LuLogOut aria-hidden size={24} />}
            title={account.kind === "taskies" ? "Sign out" : "Forget password"}
            onClick={() => run(leave)}
          />
        ) : (
          <PrefButton
            icon={<LuLogIn aria-hidden size={24} />}
            tone="accent"
            title={account.kind === "taskies" ? "Sign in" : "Enter password"}
            aria-expanded={mode === "signIn"}
            onClick={() => setMode("signIn")}
          />
        )}
        {mode === "signIn" && (
          <PrefBlock>
            {account.kind === "taskies" ? (
              <TaskiesSignIn
                again
                url={account.url}
                intent={{ kind: "again", account: account.id }}
                onCancel={() => setMode(null)}
                onToken={async (token, keys) => {
                  setMode(null);
                  try {
                    await sync?.setSecret(account.id, token);
                    if (sync && keys) await autoUnlock(sync, account.id, keys);
                  } finally {
                    if (keys) wipe(keys);
                  }
                }}
              />
            ) : (
              <PasswordForm
                onCancel={() => setMode(null)}
                onSave={async (password) => {
                  // EteSync keeps a session made from the password, never the password.
                  const secret =
                    account.kind === "etesync"
                      ? JSON.stringify(
                          await connectEtesync(account.url, account.username, password)
                        )
                      : password;
                  setMode(null);
                  await sync?.setSecret(account.id, secret);
                }}
              />
            )}
          </PrefBlock>
        )}
        <PrefButton
          icon={<LuPencil aria-hidden size={24} />}
          title="Rename"
          summary="The name in the sidebar"
          aria-label={`Rename ${account.name}`}
          onClick={() => setMode("rename")}
        />
        <PrefButton
          icon={<LuTrash2 aria-hidden size={24} />}
          tone="danger"
          title="Remove"
          summary="Stop syncing with this account on this device"
          aria-label={`Remove ${account.name}`}
          onClick={() => setMode("remove")}
        />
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
      </PrefGroup>
      {account.kind === "taskies" && signedIn && <Password account={account} />}
      {account.kind === "taskies" && signedIn && <TwoStep account={account} />}
      {account.kind === "taskies" && <Encryption account={account} />}
      {account.kind === "taskies" && signedIn && <ServerBackups account={account} />}
      {account.kind === "caldav" && <Calendars account={account} />}
    </div>
  );
}

/** Where an account syncs, and why its last sync failed. */
function AccountText({ account, status }: { account: Account; status?: AccountStatus }) {
  return (
    <>
      {KIND_LABEL[account.kind]} · {account.username ? `${account.username} at ` : ""}
      {account.url}
      {status?.message && (
        <span
          className={`mt-1 block ${status.status === "synced" ? "text-muted" : "text-overdue"}`}
        >
          {status.message}{" "}
          {status.help && (
            <a href={status.help} target="_blank" rel="noreferrer" className="underline">
              Setup help
            </a>
          )}
        </span>
      )}
    </>
  );
}

/** The status of an account and when it last synced. */
function StatusText({ status }: { status?: AccountStatus }) {
  const current = status?.status ?? "syncing";
  const time =
    current === "synced" && status?.syncedAt
      ? ` at ${new Date(status.syncedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`
      : "";
  return (
    <>
      {STATUS_LABEL[current]}
      {time}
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
    <form onSubmit={submit} className="space-y-3">
      <div>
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
      <div className="pref-actions">
        <button type="button" className="secondary-button" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary-button">
          Save
        </button>
      </div>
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
        <div className="sheet-actions pt-2">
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
