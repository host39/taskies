import type { Account, AccountKind } from "@taskies/wasm";
import { AddAccount } from "@web/components/Accounts/AddAccount";
import { AddDavx } from "@web/components/Accounts/AddDavx";
import { Calendars } from "@web/components/Accounts/Calendars";
import { Encryption } from "@web/components/Accounts/Encryption";
import { Password } from "@web/components/Accounts/Password";
import { ReconnectNotice } from "@web/components/Accounts/ReconnectNotice";
import { RenameDialog } from "@web/components/Accounts/RenameDialog";
import { ServerAccounts, ServerAccountsLink } from "@web/components/Accounts/ServerAccounts";
import { ServerBackups } from "@web/components/Accounts/ServerBackups";
import { TaskiesSignIn } from "@web/components/Accounts/TaskiesSignIn";
import { TwoStep } from "@web/components/Accounts/TwoStep";
import { Dialog } from "@web/components/Dialog/Dialog";
import { ErrorBoundary } from "@web/components/Error/ErrorBoundary";
import {
  PrefBlock,
  PrefButton,
  PrefChoice,
  PrefGroup,
  PrefItem,
  PrefRoute,
  Prefs,
} from "@web/components/Settings/Pref";
import { useUi } from "@web/components/Shell/ui";
import { settingsPath } from "@web/routes/path";
import { OriginalAccountRequired } from "@web/sync/account-identity";
import { signOut, wipe } from "@web/sync/auth";
import { SYNC_HELP } from "@web/sync/caldav";
import { hasDavx } from "@web/sync/davx";
import { UnsentAccountChanges } from "@web/sync/engine";
import { connect as connectEtesync } from "@web/sync/etesync";
import { STATUS_LABEL, useProjectAccounts, useSync, useSyncState } from "@web/sync/hooks";
import { autoUnlock } from "@web/sync/signin";
import type { AccountStatus } from "@web/sync/types";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { type FormEvent, useId, useState } from "react";
import {
  LuFolderPlus,
  LuHardDrive,
  LuLink,
  LuLogIn,
  LuLogOut,
  LuPencil,
  LuPlus,
  LuRefreshCw,
  LuTags,
  LuTrash2,
} from "react-icons/lu";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";

const KINDS = ["taskies", "caldav", "etesync", "webdav"] as const;

const KIND_LABEL: Record<AccountKind, string> = {
  taskies: "Taskies",
  caldav: "CalDAV",
  etesync: "EteSync",
  webdav: "WebDAV",
  davx: "DAVx⁵",
};

/**
 * Settings, "Accounts" (`docs/sync.md`): the sync accounts with their status, "Sync now",
 * sign-in, sign-out and removal, two-step sign-in of Taskies accounts; adding Taskies, CalDAV and EteSync accounts; and which account new
 * projects and the shared data (labels, filters, settings) go to.
 */
export function AccountsSettings() {
  const sync = useSync();
  const { accounts, status } = useSyncState();
  const workspace = useWorkspace();
  const { settings } = useWorkspaceState();
  const { run, notify } = useUi();
  // Adding is its own steps in history (`?add=new` lists the kinds, `?add=<kind>` is the form),
  // so Back goes one step up, and finishing goes back past every step to the accounts.
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const depth: number = location.state?.depth ?? 0;
  const android = hasDavx();
  const adding =
    android && params.get("add") === "davx"
      ? "davx"
      : (KINDS.find((kind) => kind === params.get("add")) ?? null);
  const choosing = params.get("add") === "new" || accounts.length === 0;
  const open = (next: Record<string, string>) => setParams(next, { state: { depth: depth + 1 } });
  const done = (connected?: string) => {
    if (depth > 0 && (window.history.state?.idx ?? 0) >= depth) navigate(-depth);
    else setParams({}, { replace: true });
    if (connected) notify({ text: `Connected to ${connected}` });
  };
  const row = settings.find((item) => item.id === "settings");
  // New projects may go to CalDAV accounts too (a new task list); shared data only to Taskies
  // accounts.
  const targets = useProjectAccounts();
  const homes = sync?.homeAccounts() ?? [];
  const local = { value: "", label: "This device only" };
  const name = (list: Account[], id: string | undefined) =>
    list.find((account) => account.id === id)?.name ?? local.label;

  // One account on a page of its own (`?account=<id>`): its status, actions and task lists.
  const viewing = accounts.find((account) => account.id === params.get("account"));
  if (viewing) {
    if (params.get("manage") === "1") return <ServerAccounts account={viewing} />;
    return (
      <Prefs>
        <AccountGroups key={viewing.id} account={viewing} status={status[viewing.id]} />
      </Prefs>
    );
  }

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
      {sync && !adding && !choosing && (
        <PrefGroup label="Sync">
          <PrefButton
            icon={<LuRefreshCw aria-hidden size={24} />}
            title="Sync Now"
            summary="Every account"
            onClick={() => sync.runAll(true)}
          />
        </PrefGroup>
      )}
      {!adding && !choosing && (
        <PrefGroup title="Accounts">
          {accounts.map((account) => {
            const current = status[account.id]?.status ?? "syncing";
            return (
              <PrefButton
                key={account.id}
                icon={<span className="sync-dot size-2.5" data-status={current} aria-hidden />}
                title={account.name}
                summary={`${STATUS_LABEL[current]} · ${KIND_LABEL[account.kind]}`}
                onClick={() => open({ account: account.id })}
              />
            );
          })}
        </PrefGroup>
      )}
      {sync && adding && (
        <PrefGroup label="Add">
          <PrefBlock>
            {adding === "davx" ? (
              <AddDavx onDone={done} />
            ) : (
              <AddAccount kind={adding} onDone={done} />
            )}
          </PrefBlock>
        </PrefGroup>
      )}
      {sync && !adding && !choosing && (
        <PrefGroup label="Add">
          <PrefButton
            icon={<LuPlus aria-hidden size={24} />}
            tone="accent"
            title="Add Account"
            onClick={() => open({ add: "new" })}
          />
        </PrefGroup>
      )}
      {sync && !adding && choosing && (
        <PrefGroup title="Add">
          <PrefButton
            icon={<LuPlus aria-hidden size={24} />}
            tone="accent"
            title="Taskies Server"
            summary="Your own Taskies server"
            onClick={() => open({ add: "taskies" })}
          />
          <PrefButton
            icon={<LuPlus aria-hidden size={24} />}
            tone="accent"
            title="CalDAV"
            summary="Nextcloud, Radicale, Fastmail and more"
            onClick={() => open({ add: "caldav" })}
          />
          <PrefButton
            icon={<LuPlus aria-hidden size={24} />}
            tone="accent"
            title="EteSync"
            summary="End-to-end encrypted task lists"
            onClick={() => open({ add: "etesync" })}
          />
          <PrefButton
            icon={<LuPlus aria-hidden size={24} />}
            tone="accent"
            title="WebDAV"
            summary="Sync through a folder on a WebDAV server"
            onClick={() => open({ add: "webdav" })}
          />
          {android && (
            <PrefButton
              icon={<LuPlus aria-hidden size={24} />}
              tone="accent"
              title="DAVx⁵"
              summary="Use an Android task list synced by DAVx⁵"
              onClick={() => open({ add: "davx" })}
            />
          )}
        </PrefGroup>
      )}
      {targets.length > 0 && !adding && !choosing && (
        <PrefGroup title="Defaults">
          <PrefChoice
            icon={<LuFolderPlus aria-hidden size={24} />}
            title="Default for New Projects"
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
              title="Default for Labels and Settings"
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
        <a href={SYNC_HELP} target="_blank" rel="noreferrer" className="underline">
          Learn More About Sync
        </a>
      </p>
    </Prefs>
  );
}

/** One account: its status and actions, then its encryption or its task lists. */
function AccountGroups({ account, status }: { account: Account; status?: AccountStatus }) {
  const sync = useSync();
  const { run } = useUi();
  const [mode, setMode] = useState<"signIn" | "rename" | "remove" | null>(null);
  const [passwords, setPasswords] = useState(0);
  const [reconnectProblem, setReconnectProblem] = useState<string>();
  const current = status?.status ?? "syncing";
  // After a 401 the token is still stored but no longer works: offer to sign in again.
  const signedIn = (sync?.hasSecret(account.id) ?? false) && current !== "signedOut";

  const closeSignIn = () => {
    setReconnectProblem(undefined);
    setMode(null);
  };
  const identity = sync?.identityName(account.id);
  const leave = async () => sync?.signOutAccount(account.id);
  if (status?.credentialsLocked)
    return (
      <PrefGroup title={account.name}>
        <PrefItem title="Device Credentials Locked" summary={status.message} />
      </PrefGroup>
    );

  return (
    <div className="flex flex-col gap-3">
      <PrefGroup title={account.name}>
        <PrefItem
          icon={<span className="sync-dot size-2.5" data-status={current} aria-hidden />}
          title={<StatusText status={status} />}
          summary={<AccountText account={account} status={status} identity={identity} />}
        />
        <PrefButton
          icon={<LuRefreshCw aria-hidden size={24} />}
          title="Sync Now"
          onClick={() => run(async () => sync?.runAccount(account.id, true))}
        />
        {account.kind === "davx" ? null : signedIn ? (
          <PrefButton
            icon={<LuLogOut aria-hidden size={24} />}
            title={account.kind === "taskies" ? "Sign Out" : "Forget Password"}
            onClick={() => run(leave)}
          />
        ) : (
          <PrefButton
            icon={<LuLogIn aria-hidden size={24} />}
            tone="accent"
            title={account.kind === "taskies" ? "Sign In" : "Enter Password"}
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
                onCancel={closeSignIn}
                onToken={async (token, keys) => {
                  setReconnectProblem(undefined);
                  try {
                    await sync?.setSecret(account.id, token, account.url);
                    if (sync && keys) await autoUnlock(sync, account.id, keys);
                    closeSignIn();
                  } catch (error) {
                    if (!(error instanceof OriginalAccountRequired)) throw error;
                    setReconnectProblem(error.message);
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
            {reconnectProblem && <ReconnectNotice message={reconnectProblem} />}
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
        <RemoveDialog open={mode === "remove"} account={account} onClose={() => setMode(null)} />
      </PrefGroup>
      {account.kind === "taskies" && (
        <>
          {signedIn && (
            <ErrorBoundary part="settings">
              <Password account={account} onChanged={() => setPasswords((count) => count + 1)} />
            </ErrorBoundary>
          )}
          {/* A new password deletes the sign-in passkeys, so the list is read again. */}
          {signedIn && (
            <ErrorBoundary part="settings">
              <TwoStep key={passwords} account={account} />
            </ErrorBoundary>
          )}
          <ErrorBoundary part="settings">
            <Encryption account={account} />
          </ErrorBoundary>
          <PrefGroup title="Connected Apps">
            <PrefRoute
              to={settingsPath("apps")}
              icon={<LuLink aria-hidden size={24} />}
              title="Habits and Milestones"
            />
          </PrefGroup>
          {signedIn && (
            <ErrorBoundary part="settings">
              <ServerAccountsLink account={account} />
              <ServerBackups key={account.id} account={account} />
            </ErrorBoundary>
          )}
        </>
      )}
      {account.kind === "caldav" && (
        <ErrorBoundary part="settings">
          <Calendars account={account} />
        </ErrorBoundary>
      )}
    </div>
  );
}

/** Where an account syncs, and why its last sync failed. */
function AccountText({
  account,
  status,
  identity,
}: {
  account: Account;
  status?: AccountStatus;
  identity?: string;
}) {
  return (
    <>
      <span className="block">
        {KIND_LABEL[account.kind]}
        {(identity || account.username) && ` · ${identity || account.username}`}
      </span>
      <span className="block break-all">{account.url}</span>
      {status?.message && (
        <span
          className={`mt-1 block ${status.status === "synced" ? "text-muted" : "text-overdue"}`}
        >
          {status.message}{" "}
          {status.help && (
            <a href={status.help} target="_blank" rel="noreferrer" className="underline">
              Setup Help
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
          App Password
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
}: {
  open: boolean;
  account: Account;
  onClose: () => void;
}) {
  const sync = useSync();
  const [review, setReview] = useState<UnsentAccountChanges>();
  const [progress, setProgress] = useState<string>();
  const [error, setError] = useState<string>();
  const close = () => {
    if (progress) return;
    setReview(undefined);
    setError(undefined);
    onClose();
  };
  const removed = async (token: string | undefined) => {
    setReview(undefined);
    onClose();
    if (token) await signOut(account.url, token);
  };
  const failed = (failure: unknown) => {
    if (failure instanceof UnsentAccountChanges) setReview(failure);
    else setError(failure instanceof Error ? failure.message : String(failure));
  };
  const remove = async (keep: boolean) => {
    if (!sync) return;
    const token = account.kind === "taskies" ? sync.secret(account.id) : undefined;
    setError(undefined);
    setProgress(keep || review ? "Removing account…" : "Checking for unsent changes…");
    try {
      await sync.removeAccount(account.id, keep, review);
      await removed(token);
    } catch (failure) {
      failed(failure);
    } finally {
      setProgress(undefined);
    }
  };
  const title = review ? "Delete Unsent Changes?" : `Remove ${account.name}?`;
  return (
    <Dialog
      open={open}
      onClose={close}
      label={title}
      className="md:w-[min(28rem,calc(100vw-2rem))]"
    >
      <div className="space-y-3 p-5">
        <h2 className="text-base font-bold">{title}</h2>
        {review ? (
          <p className="text-sm text-muted" role="alert">
            {review.count} {review.count === 1 ? "change is" : "changes are"} still waiting to sync.
            Deleting these projects can discard your only copy.
          </p>
        ) : (
          <p className="text-sm text-muted">
            Removing this account keeps its server data. If you choose to delete its local projects,
            Taskies tries to sync once more, then removes their sections, tasks, time entries and
            attachments from this device.
          </p>
        )}
        <p className="text-sm text-muted">
          Both options delete this account’s assistant chats on this device and remove the account’s
          data access from other assistant conversations.
        </p>
        {progress && (
          <p role="status" className="text-sm text-muted">
            {progress}
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-overdue">
            {error}
          </p>
        )}
        <div className="sheet-actions pt-2">
          <button
            type="button"
            className="secondary-button"
            disabled={Boolean(progress)}
            onClick={close}
            data-autofocus
          >
            Cancel
          </button>
          <button
            type="button"
            className="danger-button"
            disabled={Boolean(progress)}
            onClick={() => void remove(false)}
          >
            {review ? "Delete Unsent Changes" : "Delete from This Device"}
          </button>
          <button
            type="button"
            className="primary-button"
            disabled={Boolean(progress)}
            onClick={() => void remove(true)}
          >
            Keep as Local Projects
          </button>
        </div>
      </div>
    </Dialog>
  );
}
