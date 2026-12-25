import { CodeServer, describe, Failure, Field } from "@web/components/Accounts/Field";
import {
  AuthError,
  claimSetup,
  emailStart,
  emailVerify,
  isStep,
  type MfaStep,
  type SignIn,
} from "@web/sync/auth";
import { forget, remember } from "@web/sync/email";
import { browserStore, type Intent } from "@web/sync/signin";
import { type FormEvent, useEffect, useId, useState } from "react";

type EmailSignInProps = {
  url: string;
  intent: Intent;
  /** A first run: the account becomes the administrator with this token after the code. */
  setupToken?: string;
  /** Called with the session; `claimed` once the setup token made it the administrator. */
  onSession: (session: SignIn, claimed: boolean) => Promise<void>;
  /** The account needs a second step after the code; `done` finishes with its session. */
  onStep: (step: MfaStep, done: (session: SignIn) => Promise<void>) => void;
  onCancel: () => void;
  /** Starts on the code step for this address (tests). */
  sentTo?: string;
};

/**
 * Email sign-in: the address, then the code from the mail. The mail's link opens the
 * `/auth/email` page instead, which finishes the same sign-in in whichever tab opens it.
 */
export function EmailSignIn({
  url,
  intent,
  setupToken,
  onSession,
  onStep,
  onCancel,
  sentTo,
}: EmailSignInProps) {
  const id = useId();
  const [email, setEmail] = useState(sentTo ?? "");
  const [sent, setSent] = useState(sentTo !== undefined);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; field?: string } | null>(null);
  const [waitUntil, setWaitUntil] = useState(0);

  useEffect(() => {
    if (!waitUntil) return;
    const timer = setTimeout(() => setWaitUntil(0), Math.max(0, waitUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [waitUntil]);

  const attempt = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (caught) {
      setError({ message: describe(caught), field: (caught as AuthError).field });
      if (caught instanceof AuthError && caught.wait) setWaitUntil(Date.now() + caught.wait * 1000);
    } finally {
      setBusy(false);
    }
  };

  const start = (event: FormEvent) => {
    event.preventDefault();
    if (setupToken !== undefined && !setupToken.trim()) {
      setError({ message: "Enter the setup token first.", field: "setupToken" });
      return;
    }
    void attempt(async () => {
      const ttl = await emailStart(url, email);
      const storage = browserStore("local");
      if (storage) {
        remember(
          storage,
          { server: url, email: email.trim(), intent, setup: setupToken !== undefined },
          ttl
        );
      }
      setSent(true);
    });
  };

  const verify = (event: FormEvent) => {
    event.preventDefault();
    void attempt(async () => {
      const outcome = await emailVerify(url, { email, code });
      const storage = browserStore("local");
      if (storage) forget(storage);
      const done = async (session: SignIn) => {
        const claimed = setupToken !== undefined;
        if (claimed) await claimSetup(url, "email", session.token, setupToken);
        await onSession(session, claimed);
      };
      if (isStep(outcome)) onStep(outcome, done);
      else await done(outcome);
    });
  };

  if (!sent) {
    return (
      <form onSubmit={start} className="space-y-3" aria-label="Sign In with an Email Code">
        <Field id={`${id}-email`} label="Email Address">
          <input
            id={`${id}-email`}
            type="email"
            className="text-field"
            autoComplete="email"
            required
            value={email}
            aria-invalid={error?.field === "email" ? true : undefined}
            onChange={(event) => setEmail(event.target.value)}
          />
        </Field>
        <Failure error={error} />
        <div className="pref-actions">
          <button type="button" className="secondary-button" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="primary-button" disabled={busy || waitUntil > 0}>
            Email Me a Code
          </button>
        </div>
      </form>
    );
  }

  return (
    <form onSubmit={verify} className="space-y-3" aria-label="Enter the Code from the Mail">
      <p className="text-sm text-muted" role="status">
        If {email.trim()} can sign in here, a code is on its way. Type it below, or open the link in
        the mail in this browser.
      </p>
      <Field id={`${id}-code`} label="Code">
        <input
          id={`${id}-code`}
          className="text-field font-mono uppercase tracking-widest"
          autoComplete="one-time-code"
          // biome-ignore lint/a11y/noAutofocus: the code step follows the address the user just sent
          autoFocus
          required
          placeholder="ABCD-EFGH"
          maxLength={16}
          value={code}
          aria-invalid={error ? true : undefined}
          onChange={(event) => setCode(event.target.value)}
        />
      </Field>
      <CodeServer url={url} />
      <Failure error={error} />
      <div className="pref-actions">
        <button
          type="button"
          className="pref-text-button justify-center sm:mr-auto"
          onClick={() => {
            setSent(false);
            setCode("");
            setError(null);
          }}
        >
          Use Another Address
        </button>
        <button type="button" className="secondary-button" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary-button" disabled={busy || waitUntil > 0}>
          Sign In
        </button>
      </div>
    </form>
  );
}
