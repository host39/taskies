import { CodeServer, describe, Failure, Field } from "@web/components/Accounts/Field";
import { Dialog } from "@web/components/Dialog/Dialog";
import {
  confirmMailed,
  confirmPassword,
  emailAddress,
  failed,
  mailConfirmation,
  setupStatus,
} from "@web/sync/auth";
import { type FormEvent, type ReactNode, useEffect, useId, useState } from "react";

type Asking = { resolve: () => void; reject: (error: Error) => void };
type SignInAgain = (onDone: () => void, onCancel: () => void) => ReactNode;

/** How the person can confirm it is them: the password, and the address that gets a code. */
type Ways = { password: boolean; email?: string };
const PASSWORD_ONLY: Ways = { password: true };
const EMAIL_EXPLANATION =
  "Confirm your password to change or remove the email address. If this account has no password, sign in again first.";

/**
 * Asks the person to confirm it is them, for `confirmed`: `confirm`, and the `dialog` to render. A
 * cancelled prompt fails as `Cancelled`.
 */
export function useReauth(
  url: string,
  token: string,
  passwordOnly = false,
  options?: { explanation: string; signInAgain: SignInAgain }
): { confirm: () => Promise<void>; dialog: ReactNode } {
  const [asking, setAsking] = useState<Asking | null>(null);
  const confirm = () =>
    new Promise<void>((resolve, reject) => {
      setAsking({ resolve, reject });
    });
  const dialog = asking && (
    <ReauthDialog
      url={url}
      token={token}
      initial={passwordOnly ? PASSWORD_ONLY : undefined}
      explanation={passwordOnly ? EMAIL_EXPLANATION : options?.explanation}
      signInAgain={options?.signInAgain}
      onDone={() => {
        setAsking(null);
        asking.resolve();
      }}
      onCancel={() => {
        setAsking(null);
        const error = new Error("Cancelled.");
        error.name = "Cancelled";
        asking.reject(error);
      }}
    />
  );
  return { confirm, dialog };
}

export function ReauthDialog({
  url,
  token,
  initial,
  explanation = "A new way to sign in needs a fresh confirmation. The password stays on this device.",
  signInAgain,
  onDone,
  onCancel,
}: {
  url: string;
  token: string;
  /** The ways when already known (tests); asked from the server otherwise. */
  initial?: Ways;
  explanation?: string;
  signInAgain?: SignInAgain;
  onDone: () => void;
  onCancel: () => void;
}) {
  const id = useId();
  const [ways, setWays] = useState<Ways | null>(initial ?? null);
  const [mailed, setMailed] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string } | null>(null);

  useEffect(() => {
    if (initial) return;
    let live = true;
    Promise.all([setupStatus(url), emailAddress(url, token)]).then(
      ([{ methods }, address]) => {
        const email = methods.includes("email") ? address : undefined;
        if (live) setWays({ password: methods.includes("password"), email });
      },
      (caught) => live && setError({ message: describe(caught) })
    );
    return () => {
      live = false;
    };
  }, [initial, url, token]);

  const attempt = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (caught) {
      setError({
        message: failed(caught, "REAUTH_REQUIRED")
          ? "Sign out of this account and in again, then try once more."
          : describe(caught),
      });
    } finally {
      setBusy(false);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void attempt(async () => {
      if (mailed) await confirmMailed(url, token, value);
      else await confirmPassword(url, token, value);
      onDone();
    });
  };
  const email = ways?.email;
  const asks = mailed || ways?.password;

  return (
    <Dialog
      open
      onClose={busy ? () => undefined : onCancel}
      label="Confirm It's You"
      className="md:w-[min(28rem,calc(100vw-2rem))]"
    >
      {signingIn && signInAgain ? (
        <div className="space-y-3 p-5">
          <p className="text-sm text-muted">
            If sign-in takes you to another page, return here to try the change again.
          </p>
          {signInAgain(onDone, () => setSigningIn(false))}
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-3 p-5">
          <h2 className="text-base font-bold">Confirm It's You</h2>
          <p className="text-sm text-muted">
            {mailed ? `We sent a code to ${email}.` : explanation}
          </p>
          {asks && (
            <Field id={id} label={mailed ? "Code" : "Password"}>
              <input
                key={mailed ? "code" : "password"}
                id={id}
                type={mailed ? "text" : "password"}
                className="text-field"
                autoComplete={mailed ? "one-time-code" : "current-password"}
                required
                value={value}
                onChange={(event) => setValue(event.target.value)}
                data-autofocus
              />
            </Field>
          )}
          {mailed && <CodeServer url={url} />}
          {ways && !ways.password && !email && !signInAgain && (
            <p className="text-sm">
              This account has neither a password nor an email address on this server, so it cannot
              add this.
            </p>
          )}
          <Failure error={error} />
          {signInAgain && !mailed && (
            <button
              type="button"
              className="secondary-button w-full"
              disabled={busy}
              onClick={() => setSigningIn(true)}
            >
              Sign In Again
            </button>
          )}
          {email && !mailed && (
            <button
              type="button"
              className="secondary-button w-full"
              disabled={busy}
              onClick={() =>
                void attempt(async () => {
                  await mailConfirmation(url, token, email);
                  setValue("");
                  setMailed(true);
                })
              }
            >
              Email Me a Code
            </button>
          )}
          <div className="sheet-actions pt-1">
            <button type="button" className="secondary-button" onClick={onCancel} disabled={busy}>
              Cancel
            </button>
            {asks && (
              <button type="submit" className="primary-button" disabled={busy}>
                Continue
              </button>
            )}
          </div>
        </form>
      )}
    </Dialog>
  );
}
