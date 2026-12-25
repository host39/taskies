import type { Account } from "@taskies/wasm";
import { describe, Failure, Field } from "@web/components/Accounts/Field";
import { useProof } from "@web/components/Accounts/useProof";
import { ConfirmDialog } from "@web/components/Dialog/ConfirmDialog";
import { Dialog } from "@web/components/Dialog/Dialog";
import { PrefButton, PrefGroup } from "@web/components/Settings/Pref";
import {
  changePassword,
  emailAddress,
  endedNote,
  failed,
  type PasswordSet,
  removeEmail,
  setupStatus,
  stepped,
} from "@web/sync/auth";
import type { PasswordRewrap } from "@web/sync/engine";
import { useSync } from "@web/sync/hooks";
import { type FormEvent, useEffect, useId, useState } from "react";
import { LuKeyRound, LuMailX } from "react-icons/lu";

/** What a password change says once done, by what happened to the vault's password slot. */
const CHANGED: Record<PasswordRewrap, string> = {
  rewrapped:
    "Password changed. It also unlocks encryption, as before. Other devices have to sign in again.",
  stale:
    "Password changed. Other devices have to sign in again. This device is locked, so your password unlock is out of date: unlock another way, then replace it under End-to-end encryption.",
  none: "Password changed. Other devices have to sign in again.",
};

/**
 * Settings, Accounts: the sign-in password of a Taskies account, where the server offers
 * password sign-in. "Change password" runs OPAQUE on this device (the passwords never leave it),
 * steps the session up first where two-step sign-in asks for it, and then wraps the vault's
 * password slot again with the new password's export key (`docs/e2ee.md`, "Password Slot").
 */
export function Password({ account, onChanged }: { account: Account; onChanged: () => void }) {
  const sync = useSync();
  const token = sync?.secret(account.id);
  const [offered, setOffered] = useState(false);
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [mail, setMail] = useState<string | null>(null);

  useEffect(() => {
    if (!token) return;
    let live = true;
    emailAddress(account.url, token).then(
      (address) => live && setMail(address ?? null),
      () => undefined
    );
    setupStatus(account.url).then(
      (setup) => live && setOffered(setup.methods.includes("password")),
      () => undefined
    );
    return () => {
      live = false;
    };
  }, [account.url, token]);

  if (!token || !offered) return null;
  return (
    <PrefGroup title="Sign-In Password">
      <PrefButton
        icon={<LuKeyRound aria-hidden size={24} />}
        title="Change Password"
        summary={done ?? "The password stays on this device; the server never sees it."}
        onClick={() => {
          setDone(null);
          setOpen(true);
        }}
      />
      {mail && (
        <RemoveMail
          account={account}
          token={token}
          mail={mail}
          onDone={(result) => {
            setMail(null);
            setDone(result);
          }}
        />
      )}
      <ChangeDialog
        open={open}
        account={account}
        token={token}
        onClose={(result) => {
          setOpen(false);
          if (!result) return;
          setDone(result);
          onChanged();
        }}
      />
    </PrefGroup>
  );
}

function ChangeDialog({
  open,
  account,
  token,
  onClose,
}: {
  open: boolean;
  account: Account;
  token: string;
  /** Closes the dialog, with what to say when the password changed. */
  onClose: (result?: string) => void;
}) {
  const sync = useSync();
  const id = useId();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ message: string } | null>(null);
  const url = account.url;
  const { ask, dialog } = useProof(url, token);

  const close = (result?: string, ended?: PasswordSet) => {
    setCurrent("");
    setNext("");
    setAgain("");
    setProblem(null);
    const note = ended && endedNote(ended);
    onClose(note ? `${result} ${note}` : result);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (next !== again) return setProblem({ message: "The two new passwords differ." });
    setBusy(true);
    setProblem(null);
    try {
      const { exportKey, ...ended } = await stepped(url, token, ask, () =>
        changePassword(url, token, { current, next })
      );
      // The new password's export key wraps the password slot again at once, then is zeroed.
      let result: PasswordRewrap = "none";
      try {
        if (sync) result = await sync.rewrapPassword(account.id, exportKey);
      } catch (caught) {
        close(
          `Password changed, but your password unlock could not be updated (${describe(caught)}). Unlock another way, then replace it under End-to-end encryption.`,
          ended
        );
        return;
      } finally {
        exportKey.fill(0);
      }
      close(CHANGED[result], ended);
    } catch (caught) {
      if (!(caught instanceof Error && caught.name === "Cancelled")) {
        setProblem({ message: describe(caught) });
      }
    } finally {
      setBusy(false);
    }
  };

  const field = (name: string, label: string, value: string, set: (value: string) => void) => (
    <Field id={`${id}-${name}`} label={label}>
      <input
        id={`${id}-${name}`}
        type="password"
        className="text-field"
        required
        minLength={name === "current" ? undefined : 12}
        autoComplete={name === "current" ? "current-password" : "new-password"}
        value={value}
        onChange={(event) => set(event.target.value)}
        data-autofocus={name === "current" ? true : undefined}
      />
    </Field>
  );

  return (
    <>
      <Dialog
        open={open}
        onClose={busy ? () => undefined : () => close()}
        label="Change Password"
        className="md:w-[min(32rem,calc(100vw-2rem))]"
      >
        <form onSubmit={submit} className="space-y-3 p-5">
          <h2 className="text-base font-bold">Change password</h2>
          <p className="text-sm text-muted">
            Other devices signed in to {account.name} have to sign in again. If your password
            unlocks encryption, the new one does from now on.
          </p>
          {field("current", "Current password", current, setCurrent)}
          {field("next", "New password", next, setNext)}
          {field("again", "New password again", again, setAgain)}
          <Failure error={problem} />
          <div className="sheet-actions pt-1">
            <button
              type="button"
              className="secondary-button"
              onClick={() => close()}
              disabled={busy}
            >
              Cancel
            </button>
            <button type="submit" className="primary-button" disabled={busy}>
              {busy ? "Changing..." : "Change password"}
            </button>
          </div>
        </form>
      </Dialog>
      {dialog}
    </>
  );
}

/** Removes the address whose mailed codes can sign in. */
function RemoveMail({
  account,
  token,
  mail,
  onDone,
}: {
  account: Account;
  token: string;
  mail: string;
  /** What to say once it is removed. */
  onDone: (result: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const { ask, dialog } = useProof(account.url, token);
  const remove = async () => {
    setOpen(false);
    setProblem(null);
    try {
      await stepped(account.url, token, ask, () => removeEmail(account.url, token));
      onDone(`${mail} can no longer sign in.`);
    } catch (caught) {
      if (caught instanceof Error && caught.name === "Cancelled") return;
      setProblem(
        failed(caught, "REAUTH_REQUIRED")
          ? "Sign out of this account and in again, then remove it."
          : describe(caught)
      );
    }
  };
  return (
    <>
      <PrefButton
        icon={<LuMailX aria-hidden size={24} />}
        title="Remove Email Address"
        summary={problem ?? `Codes mailed to ${mail} sign in to this account.`}
        onClick={() => setOpen(true)}
      />
      <ConfirmDialog
        open={open}
        title={`Remove ${mail}?`}
        confirm="Remove"
        onCancel={() => setOpen(false)}
        onConfirm={() => void remove()}
      >
        Codes mailed to it no longer sign in or recover the password. Other devices signed in to
        this account have to sign in again.
      </ConfirmDialog>
      {dialog}
    </>
  );
}
