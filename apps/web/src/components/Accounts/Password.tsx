import type { Account } from "@taskies/wasm";
import { describe, Failure, Field } from "@web/components/Accounts/Field";
import { ProofDialog } from "@web/components/Accounts/TwoStep";
import { Dialog } from "@web/components/Dialog/Dialog";
import { PrefButton, PrefGroup } from "@web/components/Settings/Pref";
import {
  type Ask,
  changePassword,
  mfaStatus,
  type Proof,
  setupStatus,
  stepped,
  stepUpOptions,
} from "@web/sync/auth";
import type { PasswordRewrap } from "@web/sync/engine";
import { useSync } from "@web/sync/hooks";
import { signInKey, signInKeys } from "@web/sync/webauthn";
import { type FormEvent, useEffect, useId, useState } from "react";
import { LuKeyRound } from "react-icons/lu";

/** What a password change says once done, by what happened to the vault's password slot. */
const CHANGED: Record<PasswordRewrap, string> = {
  rewrapped:
    "Password changed. It also unlocks encryption, as before. Other devices have to sign in again.",
  stale:
    "Password changed. Other devices have to sign in again. This device is locked, so your password unlock is out of date: unlock another way, then replace it under End-to-end encryption.",
  none: "Password changed. Other devices have to sign in again.",
};

/** A factor prompt waiting for the person (the step-up a password change may need). */
type Asking = {
  again: boolean;
  code: boolean;
  recovery: boolean;
  key: boolean;
  resolve: (proof: Proof) => void;
  reject: (error: Error) => void;
};

function cancelled(): Error {
  const error = new Error("Cancelled.");
  error.name = "Cancelled";
  return error;
}

/**
 * Settings, Accounts: the sign-in password of a Taskies account, where the server offers
 * password sign-in. "Change password" runs OPAQUE on this device (the passwords never leave it),
 * steps the session up first where two-step sign-in asks for it, and then wraps the vault's
 * password slot again with the new password's export key (`docs/e2ee.md`, "Password Slot").
 */
export function Password({ account }: { account: Account }) {
  const sync = useSync();
  const token = sync?.secret(account.id);
  const [offered, setOffered] = useState(false);
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setupStatus(account.url).then(
      (setup) => live && setOffered(setup.methods.includes("password")),
      () => undefined
    );
    return () => {
      live = false;
    };
  }, [account.url]);

  if (!token || !offered) return null;
  return (
    <PrefGroup title="Sign-in password">
      <PrefButton
        icon={<LuKeyRound aria-hidden size={24} />}
        title="Change password"
        summary={done ?? "The password stays on this device; the server never sees it."}
        onClick={() => {
          setDone(null);
          setOpen(true);
        }}
      />
      <ChangeDialog
        open={open}
        account={account}
        token={token}
        onClose={(result) => {
          setOpen(false);
          if (result) setDone(result);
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
  const [asking, setAsking] = useState<Asking | null>(null);
  const url = account.url;

  const close = (result?: string) => {
    setCurrent("");
    setNext("");
    setAgain("");
    setProblem(null);
    onClose(result);
  };

  // A step-up asks for whichever factor the account has and this device can give.
  const ask: Ask = async (repeat) => {
    const status = await mfaStatus(url, token);
    const factors = status?.factors ?? [];
    const codes = status?.recoveryCodes ?? 0;
    return new Promise<Proof>((resolve, reject) =>
      setAsking({
        again: repeat,
        code: factors.includes("totp") || codes > 0,
        recovery: codes > 0,
        key: factors.includes("webauthn") && signInKeys(),
        resolve,
        reject,
      })
    );
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (next !== again) return setProblem({ message: "The two new passwords differ." });
    setBusy(true);
    setProblem(null);
    try {
      const exportKey = await stepped(url, token, ask, () =>
        changePassword(url, token, { current, next })
      );
      // The new password's export key wraps the password slot again at once, then is zeroed.
      let result: PasswordRewrap = "none";
      try {
        if (sync) result = await sync.rewrapPassword(account.id, exportKey);
      } catch (caught) {
        close(
          `Password changed, but your password unlock could not be updated (${describe(caught)}). Unlock another way, then replace it under End-to-end encryption.`
        );
        return;
      } finally {
        exportKey.fill(0);
      }
      close(CHANGED[result]);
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
        label="Change password"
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
      {asking && (
        <ProofDialog
          open
          again={asking.again}
          code={asking.code}
          recovery={asking.recovery}
          onKey={
            asking.key
              ? async () => ({ credential: await signInKey(await stepUpOptions(url, token)) })
              : undefined
          }
          onProof={(proof) => {
            setAsking(null);
            asking.resolve(proof);
          }}
          onCancel={() => {
            setAsking(null);
            asking.reject(cancelled());
          }}
        />
      )}
    </>
  );
}
