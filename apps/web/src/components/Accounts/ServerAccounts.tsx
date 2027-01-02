import type { Account } from "@taskies/wasm";
import { describe } from "@web/components/Accounts/Field";
import { ProofDialog } from "@web/components/Accounts/TwoStep";
import { useReauth } from "@web/components/Accounts/useReauth";
import { ConfirmDialog } from "@web/components/Dialog/ConfirmDialog";
import { Dialog } from "@web/components/Dialog/Dialog";
import { PrefBlock, PrefGroup, PrefItem, PrefRoute, Prefs } from "@web/components/Settings/Pref";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import { isNative } from "@web/native";
import path, { settingsPath } from "@web/routes/path";
import {
  ADMIN_PAGE_SIZE,
  type AdminAccount,
  type AdminAction,
  type AdminEnrollment,
  adminAccountState,
  adminClient,
  canManage,
  readEnrollment,
} from "@web/sync/admin";
import {
  AuthError,
  confirmed,
  failed,
  type MfaStatus,
  mfaStatus,
  type Proof,
  type Setup,
  setupStatus,
  stepped,
  stepUpOptions,
} from "@web/sync/auth";
import { useSync } from "@web/sync/hooks";
import { signInKey, signInKeys } from "@web/sync/webauthn";
import { type FormEvent, useEffect, useRef, useState } from "react";

type Change = AdminAction | "resetPassword";
type Selection = { user: AdminAccount; action: Change };
type Prompt = {
  resolve: (proof: Proof) => void;
  reject: (error: Error) => void;
  status: MfaStatus | null;
};
type Page = Awaited<ReturnType<ReturnType<typeof adminClient>["list"]>>;

const actions: Record<Change, { label: string; detail: string }> = {
  approve: {
    label: "Approve Account",
    detail: "The account will be able to sync with this server.",
  },
  disable: {
    label: "Disable Account",
    detail: "This ends the account's sessions and prevents it from signing in or syncing.",
  },
  enable: { label: "Enable Account", detail: "The account will be able to sign in again." },
  unlock: { label: "Unlock Account", detail: "This clears the password lockout." },
  removeEmail: {
    label: "Remove Email Address",
    detail:
      "Email sign-in and password recovery at this address will stop working. This will end the account's sessions.",
  },
  resetFactors: {
    label: "Reset Two-Step Sign-In",
    detail:
      "This removes authenticator apps, security keys, passkeys, and recovery codes, and ends the account's sessions.",
  },
  resetPassword: {
    label: "Reset Password",
    detail:
      "This ends the account's sessions, removes its current password and sign-in passkeys, and creates a link to set a new password. Email sign-in may still work.",
  },
  delete: {
    label: "Delete Account",
    detail:
      "This permanently deletes the sign-in account, its lists and sections, tasks, files, time entries, labels, filters, saved views, synced settings, server backups and the backup schedule. This removes its membership in other lists. People with access to its shared lists lose that access.",
  },
};

function cancellation(): Error {
  const error = new Error("Cancelled.");
  error.name = "Cancelled";
  return error;
}

export function ServerAccountsLink({ account }: { account: Account }) {
  const token = useSync()?.secret(account.id);
  const [verified, setVerified] = useState<string>();
  useEffect(() => {
    let current = true;
    if (token) {
      void adminClient(account.url, token)
        .self()
        .then(
          (self) => {
            if (current) setVerified(canManage(self) ? token : undefined);
          },
          () => {
            if (current) setVerified(undefined);
          }
        );
    }
    return () => {
      current = false;
    };
  }, [account.url, token]);
  if (!token || verified !== token) return null;
  const query = new URLSearchParams({ account: account.id, manage: "1" });
  return (
    <PrefGroup title="Server Administration">
      <PrefRoute to={`${settingsPath("accounts")}?${query}`} title="Manage Server Accounts" />
    </PrefGroup>
  );
}

export function ServerAccounts({ account }: { account: Account }) {
  const token = useSync()?.secret(account.id);
  return token && account.kind === "taskies" ? (
    <Manage key={token} account={account} token={token} />
  ) : (
    <StatusNotice tone="error" title="Administrator Sign-In Required">
      Sign in to this Taskies server to manage its accounts.
    </StatusNotice>
  );
}

function Manage({ account, token }: { account: Account; token: string }) {
  const { url } = account;
  const api = adminClient(url, token);
  const canEnroll =
    !isNative() &&
    readEnrollment(new URLSearchParams({ server: url, token: "_" }).toString()) !== null;
  const [self, setSelf] = useState<AdminAccount>();
  const [setup, setSetup] = useState<Setup>();
  const passwords = setup?.methods.includes("password") === true;
  const [page, setPage] = useState<Page>();
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string>();
  const [confirmation, setConfirmation] = useState<Selection>();
  const [inviting, setInviting] = useState(false);
  const [enrollment, setEnrollment] = useState<AdminEnrollment>();
  const [notice, setNotice] = useState<string>();
  const [prompt, setPrompt] = useState<Prompt>();
  const pending = useRef<Prompt | undefined>(undefined);
  const live = useRef(false);
  const reauth = useReauth(url, token);

  const closeProof = (proof?: Proof) => {
    const current = pending.current;
    pending.current = undefined;
    setPrompt(undefined);
    if (proof) current?.resolve(proof);
    else current?.reject(cancellation());
  };

  const ask = async () => {
    const status = await mfaStatus(url, token);
    if (!live.current) throw cancellation();
    return new Promise<Proof>((resolve, reject) => {
      pending.current?.reject(cancellation());
      const current = { resolve, reject, status };
      pending.current = current;
      setPrompt(current);
    });
  };

  const verified = <T,>(action: () => Promise<T>) =>
    confirmed(reauth.confirm, () =>
      stepped(url, token, ask, () => {
        if (!live.current) return Promise.reject(cancellation());
        return action();
      })
    );

  const attempt = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      await action();
    } catch (caught) {
      if (!(caught instanceof Error && caught.name === "Cancelled")) {
        setError(
          failed(caught, "MFA_ENROLLMENT_REQUIRED")
            ? "Set up Two-Step Sign-In for this administrator account, then try again."
            : describe(caught)
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const loadPage = async (start: number) => {
    let result = await verified(() => api.list(start));
    const last = Math.max(0, Math.ceil(result.total / ADMIN_PAGE_SIZE) - 1) * ADMIN_PAGE_SIZE;
    if (start > last) {
      start = last;
      result = await verified(() => api.list(start));
    }
    if (live.current) {
      setPage(result);
      setOffset(start);
    }
  };

  const load = () =>
    attempt(async () => {
      const account = await api.self();
      if (!live.current) return;
      if (!canManage(account)) {
        setSelf(undefined);
        setPage(undefined);
        throw new Error("This account does not administer this server.");
      }
      setSelf(account);
      const capabilities = await setupStatus(url).catch(() => undefined);
      if (!live.current) return;
      setSetup(capabilities);
      await loadPage(offset);
    });

  // One initial load per server session. A pending proof is always cancelled on leaving the page.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the parent remounts this view when the session changes.
  useEffect(() => {
    live.current = true;
    void load();
    return () => {
      live.current = false;
      pending.current?.reject(cancellation());
      pending.current = undefined;
    };
  }, []);

  const change = ({ user, action }: Selection) => {
    setConfirmation(undefined);
    void attempt(async () => {
      if (action === "resetPassword") {
        setEnrollment(await verified(() => api.resetPassword(user.id)));
      } else {
        try {
          await verified(() => api.change(user.id, action));
        } catch (caught) {
          if (
            action === "resetFactors" &&
            caught instanceof AuthError &&
            [404, 405].includes(caught.status)
          ) {
            throw new Error(
              "Administrator reset of two-step sign-in is unavailable on this server."
            );
          }
          throw caught;
        }
        setNotice("Account updated.");
      }
      await loadPage(offset);
    });
  };

  const invite = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const username = String(fields.get("username") ?? "");
    const displayName = String(fields.get("displayName") ?? "");
    setInviting(false);
    void attempt(async () => {
      setEnrollment(await verified(() => api.invite(username, displayName)));
      await loadPage(offset);
    });
  };

  return (
    <Prefs>
      <PrefGroup title="Manage Server Accounts">
        <PrefItem title={account.name} summary={url} />
        {page && self && passwords && canEnroll && (
          <PrefBlock>
            <button
              type="button"
              className="primary-button"
              disabled={busy}
              onClick={() => setInviting(true)}
            >
              Invite Account
            </button>
          </PrefBlock>
        )}
      </PrefGroup>
      {busy && !page && !prompt && <StatusNotice tone="loading" title="Loading Accounts…" />}
      {!busy && !page && !error && (
        <button type="button" className="secondary-button self-start" onClick={() => void load()}>
          Open Account List
        </button>
      )}
      {error && (
        <StatusNotice tone="error" title="Account Management Unavailable">
          {error}{" "}
          <button type="button" className="underline" disabled={busy} onClick={() => void load()}>
            Try Again
          </button>
        </StatusNotice>
      )}
      {notice && (
        <p role="status" className="text-sm text-muted">
          {notice}
        </p>
      )}
      {page && (
        <PrefGroup title="Server Accounts">
          {page.items.map((user) => (
            <AccountRow
              key={user.id}
              user={user}
              own={user.id === self?.id}
              busy={busy}
              passwords={passwords}
              factors={setup?.administratorMfaReset === true}
              canEnroll={canEnroll && setup?.administratorPasswordEnrollment === true}
              select={(action) => setConfirmation({ user, action })}
            />
          ))}
          <PrefBlock>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                className="secondary-button"
                disabled={busy || offset === 0}
                onClick={() => void attempt(() => loadPage(offset - ADMIN_PAGE_SIZE))}
              >
                Previous
              </button>
              <span className="text-sm text-muted">
                {page.total ? offset + 1 : 0}–{offset + page.items.length} of {page.total}
              </span>
              <button
                type="button"
                className="secondary-button"
                disabled={busy || offset + ADMIN_PAGE_SIZE >= page.total}
                onClick={() => void attempt(() => loadPage(offset + ADMIN_PAGE_SIZE))}
              >
                Next
              </button>
            </div>
          </PrefBlock>
        </PrefGroup>
      )}
      {confirmation && (
        <ConfirmDialog
          open
          title={actions[confirmation.action].label}
          confirm={actions[confirmation.action].label}
          onCancel={() => setConfirmation(undefined)}
          onConfirm={() => change(confirmation)}
        >
          <p className="mb-2 font-semibold">
            {confirmation.user.displayName} · {confirmation.user.username}
          </p>
          <p>{actions[confirmation.action].detail}</p>
        </ConfirmDialog>
      )}
      {inviting && <InviteDialog close={() => setInviting(false)} invite={invite} />}
      {enrollment && (
        <EnrollmentDialog
          enrollment={enrollment}
          server={url}
          close={() => setEnrollment(undefined)}
        />
      )}
      {reauth.dialog}
      {prompt && (
        <ProofDialog
          open
          again={false}
          code={prompt.status?.factors.includes("totp") || (prompt.status?.recoveryCodes ?? 0) > 0}
          recovery={(prompt.status?.recoveryCodes ?? 0) > 0}
          onKey={
            signInKeys() && prompt.status?.factors.includes("webauthn")
              ? async () => ({ credential: await signInKey(await stepUpOptions(url, token)) })
              : undefined
          }
          onProof={closeProof}
          onCancel={() => closeProof()}
        />
      )}
    </Prefs>
  );
}

function AccountRow({
  user,
  own,
  busy,
  passwords,
  factors,
  canEnroll,
  select,
}: {
  user: AdminAccount;
  own: boolean;
  busy: boolean;
  passwords: boolean;
  factors: boolean;
  canEnroll: boolean;
  select: (action: Change) => void;
}) {
  const state = adminAccountState(user);
  const role =
    user.role === "administrator" ? "Administrator" : user.role === "manager" ? "Manager" : "User";
  const available = own ? [] : accountActions(user, state, { passwords, factors, canEnroll });
  return (
    <PrefBlock>
      <h3 className="font-semibold wrap-anywhere">
        {user.displayName || user.username}
        {own && " (You)"}
      </h3>
      <p className="text-sm text-muted wrap-anywhere">
        {user.username} · {role} · {state}
      </p>
      {available.length > 0 && (
        <details className="mt-2">
          <summary
            className="min-h-10 cursor-pointer py-2 text-sm font-medium"
            aria-label={`Manage ${user.username}`}
          >
            Manage Account
          </summary>
          <div className="flex flex-wrap gap-2 py-2">
            {available.map((action) => (
              <button
                key={action}
                type="button"
                className="secondary-button"
                disabled={busy}
                onClick={() => select(action)}
              >
                {actions[action].label}
              </button>
            ))}
          </div>
        </details>
      )}
    </PrefBlock>
  );
}

function accountActions(
  user: AdminAccount,
  state: string,
  { passwords, factors, canEnroll }: { passwords: boolean; factors: boolean; canEnroll: boolean }
): Change[] {
  const available: Change[] = [];
  if (user.pending && !user.disabled) available.push("approve");
  available.push(user.disabled ? "enable" : "disable");
  if (passwords && state === "Locked") available.push("unlock");
  if (passwords && canEnroll) available.push("resetPassword");
  if (factors) available.push("resetFactors");
  if (user.email) available.push("removeEmail");
  available.push("delete");
  return available;
}

function InviteDialog({
  close,
  invite,
}: {
  close: () => void;
  invite: (event: FormEvent<HTMLFormElement>) => void;
}) {
  return (
    <Dialog open label="Invite Account" onClose={close}>
      <form className="space-y-4 p-5" onSubmit={invite}>
        <h2 className="font-bold">Invite Account</h2>
        <label className="block text-sm">
          Username
          <input
            className="text-field mt-1 w-full"
            name="username"
            required
            minLength={3}
            maxLength={32}
            pattern="[A-Za-z0-9_]+"
            data-autofocus
          />
        </label>
        <label className="block text-sm">
          Display Name
          <input className="text-field mt-1 w-full" name="displayName" required maxLength={80} />
        </label>
        <div className="sheet-actions">
          <button type="button" className="secondary-button" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="primary-button">
            Create Invitation
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function EnrollmentDialog({
  enrollment,
  server,
  close,
}: {
  enrollment: AdminEnrollment;
  server: string;
  close: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const link = new URL(path.authEnroll, window.location.origin);
  link.hash = new URLSearchParams({ server, token: enrollment.enrollment }).toString();
  return (
    <Dialog open label="Password Setup Link" onClose={close}>
      <div className="space-y-3 p-5">
        <h2 className="font-bold">Password Setup Link</h2>
        <p className="text-sm">
          Share this single-use link privately with {enrollment.user.username}. It expires{" "}
          {new Date(enrollment.expiresAt).toLocaleString()}.
        </p>
        <input
          aria-label="Password Setup Link"
          className="pref-input w-full"
          value={link.href}
          readOnly
          onFocus={(event) => event.currentTarget.select()}
        />
        <div className="sheet-actions">
          <button type="button" className="secondary-button" onClick={close}>
            Close
          </button>
          <button
            type="button"
            className="primary-button"
            onClick={() =>
              void navigator.clipboard?.writeText(link.href).then(
                () => setCopied(true),
                () => setCopied(false)
              )
            }
          >
            {copied ? "Copied" : "Copy Link"}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
