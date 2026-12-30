import type { Account } from "@taskies/wasm";
import { CodeServer, describe, Failure, Field } from "@web/components/Accounts/Field";
import { useProof } from "@web/components/Accounts/useProof";
import { useReauth } from "@web/components/Accounts/useReauth";
import { ConfirmDialog } from "@web/components/Dialog/ConfirmDialog";
import { Dialog } from "@web/components/Dialog/Dialog";
import { PrefButton, PrefGroup } from "@web/components/Settings/Pref";
import {
  changePassword,
  confirmed,
  confirmMailed,
  emailAddress,
  endedNote,
  failed,
  mailConfirmation,
  type PasswordSet,
  removeEmail,
  type Setup,
  setupStatus,
  stepped,
} from "@web/sync/auth";
import type { PasswordRewrap } from "@web/sync/engine";
import { useSync } from "@web/sync/hooks";
import { type FormEvent, useEffect, useId, useState } from "react";
import { LuKeyRound, LuMail, LuMailX } from "react-icons/lu";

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
  const [setup, setSetup] = useState<Setup>();
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [mail, setMail] = useState<string | null>();

  useEffect(() => {
    if (!token) return;
    let live = true;
    emailAddress(account.url, token).then(
      (address) => live && setMail(address ?? null),
      () => undefined
    );
    setupStatus(account.url).then(
      (setup) => live && setSetup(setup),
      () => undefined
    );
    return () => {
      live = false;
    };
  }, [account.url, token]);

  const password = setup?.methods.includes("password");
  const email = setup?.methods.includes("email") && mail !== undefined;
  if (!token || (!password && !email)) return null;
  return (
    <PrefGroup title={email ? "Sign-In Details" : "Sign-In Password"}>
      {password && (
        <PrefButton
          icon={<LuKeyRound aria-hidden size={24} />}
          title="Change Password"
          summary={done ?? "The password stays on this device; the server never sees it."}
          onClick={() => {
            setDone(null);
            setOpen(true);
          }}
        />
      )}
      {email && <EmailSettings url={account.url} token={token} mail={mail} onChanged={setMail} />}
      <ChangeDialog
        open={open}
        account={account}
        token={token}
        passwordMinLength={setup?.passwordMinLength}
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
  passwordMinLength,
  onClose,
}: {
  open: boolean;
  account: Account;
  token: string;
  passwordMinLength?: number;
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
        changePassword(url, token, { username: account.username, current, next, passwordMinLength })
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
        minLength={name === "current" ? undefined : passwordMinLength}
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

/** Changes or removes the address whose mailed codes can sign in. */
function EmailSettings({
  url,
  token,
  mail,
  onChanged,
}: {
  url: string;
  token: string;
  mail: string | null;
  onChanged: (mail: string | null) => void;
}) {
  const id = useId();
  const [removing, setRemoving] = useState(false);
  const [changing, setChanging] = useState(false);
  const [sent, setSent] = useState(false);
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const proof = useProof(url, token);
  const reauth = useReauth(url, token, true);
  const authorized = (action: () => Promise<void>) =>
    confirmed(reauth.confirm, () => stepped(url, token, proof.ask, action));
  const describeEmailError = (caught: unknown) =>
    failed(caught, "REAUTH_REQUIRED")
      ? "Sign in again before changing your email address."
      : describe(caught);
  const close = () => {
    setChanging(false);
    setSent(false);
    setAddress("");
    setCode("");
    setProblem(null);
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setProblem(null);
    try {
      if (sent) {
        await confirmMailed(url, token, code);
        onChanged(address.trim());
        close();
      } else {
        await authorized(() => mailConfirmation(url, token, address));
        setSent(true);
      }
    } catch (caught) {
      if (caught instanceof Error && caught.name === "Cancelled") return;
      setProblem(describeEmailError(caught));
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setRemoving(false);
    setProblem(null);
    setBusy(true);
    try {
      await authorized(() => removeEmail(url, token));
      onChanged(null);
    } catch (caught) {
      if (caught instanceof Error && caught.name === "Cancelled") return;
      setProblem(describeEmailError(caught));
    } finally {
      setBusy(false);
    }
  };
  const title = mail ? "Change Email Address" : "Add Email Address";
  return (
    <>
      <PrefButton
        icon={<LuMail aria-hidden size={24} />}
        title={title}
        summary={mail ?? "Add an address to receive sign-in codes."}
        disabled={busy}
        onClick={() => {
          setProblem(null);
          setChanging(true);
        }}
      />
      <Dialog
        open={changing}
        label={title}
        onClose={busy ? () => undefined : close}
        className="md:w-[min(28rem,calc(100vw-2rem))]"
      >
        <form className="space-y-3 p-5" onSubmit={(event) => void submit(event)}>
          <h2 className="text-base font-bold">{title}</h2>
          {sent && <p className="text-sm text-muted">We sent a code to {address.trim()}.</p>}
          <Field id={id} label={sent ? "Email Code" : "New Email Address"}>
            <input
              key={sent ? "code" : "address"}
              id={id}
              type={sent ? "text" : "email"}
              autoComplete={sent ? "one-time-code" : "email"}
              className="text-field"
              data-autofocus
              required
              disabled={busy}
              value={sent ? code : address}
              onChange={(event) => (sent ? setCode : setAddress)(event.target.value)}
            />
          </Field>
          {sent && <CodeServer url={url} />}
          <Failure error={problem ? { message: problem } : null} />
          <div className="sheet-actions pt-1">
            <button type="button" className="secondary-button" disabled={busy} onClick={close}>
              Cancel
            </button>
            <button type="submit" className="primary-button" disabled={busy}>
              {sent ? "Verify Email Address" : "Send Verification Code"}
            </button>
          </div>
        </form>
      </Dialog>
      {mail && (
        <>
          <PrefButton
            icon={<LuMailX aria-hidden size={24} />}
            title="Remove Email Address"
            summary={`Codes mailed to ${mail} sign in to this account.`}
            disabled={busy}
            onClick={() => {
              setProblem(null);
              setRemoving(true);
            }}
          />
          <ConfirmDialog
            open={removing}
            title={`Remove ${mail}?`}
            confirm="Remove"
            onCancel={() => setRemoving(false)}
            onConfirm={() => void remove()}
          >
            Codes mailed to it no longer sign in or recover the password. Other devices signed in to
            this account have to sign in again.
          </ConfirmDialog>
        </>
      )}
      {!changing && <Failure error={problem ? { message: problem } : null} />}
      {proof.dialog}
      {reauth.dialog}
    </>
  );
}
