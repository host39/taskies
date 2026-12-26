import { CodeServer, describe, Failure, Field } from "@web/components/Accounts/Field";
import { AuthError, endedNote, enroll, forgotPassword, resetPassword } from "@web/sync/auth";
import { masked } from "@web/sync/email";
import { forget, remember } from "@web/sync/recovery";
import { browserStore } from "@web/sync/signin";
import { type FormEvent, useEffect, useId, useState } from "react";

/** The shortest new password; the server's own rule, checked on the device. */
export const MIN_PASSWORD = 12;

type Problem = { message: string; field?: string } | null;

type Step =
  | { step: "email" }
  | { step: "code"; email: string }
  | { step: "password"; enrollment: string }
  | { step: "done"; username: string; note: string; contentNeedsKey: boolean };

type PasswordRecoveryProps = {
  url: string;
  /** Back to the sign-in form, with the account's username once the password changed. */
  onBack: (username?: string) => void;
  /** Starts on this step (tests). */
  initial?: Step;
};

export function RecoveredDataNote({ contentNeedsKey }: { contentNeedsKey: boolean }) {
  return (
    <p className="text-sm text-muted">
      {contentNeedsKey
        ? "Encrypted data requires an existing unlock method, such as a recovery key or an unlocked device. If your old password unlocked data, replace its stale password slot after unlocking with another method."
        : "Your encrypted data stays in place."}
    </p>
  );
}

/**
 * Forgot password: the address, the code from the mail, then the new password. The mail's link
 * opens the `/auth/recover` page instead, which sets the password in whichever tab opens it.
 */
export function PasswordRecovery({ url, onBack, initial }: PasswordRecoveryProps) {
  const [state, setState] = useState<Step>(initial ?? { step: "email" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Problem>(null);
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

  const status = { busy: busy || waitUntil > 0, error };

  if (state.step === "email") {
    return (
      <EmailStep
        {...status}
        onCancel={() => onBack()}
        onSend={(email) =>
          attempt(async () => {
            const ttl = await forgotPassword(url, email);
            const storage = browserStore("local");
            if (storage) remember(storage, { server: url, email: email.trim() }, ttl);
            setState({ step: "code", email: email.trim() });
          })
        }
      />
    );
  }
  if (state.step === "code") {
    const { email } = state;
    return (
      <CodeStep
        {...status}
        url={url}
        email={email}
        onCancel={() => onBack()}
        onBackStep={() => {
          setError(null);
          setState({ step: "email" });
        }}
        onVerify={(code) =>
          attempt(async () => {
            const reset = await resetPassword(url, { email, code });
            const storage = browserStore("local");
            if (storage) forget(storage);
            setState({ step: "password", enrollment: reset.enrollment });
          })
        }
      />
    );
  }
  if (state.step === "password") {
    const { enrollment } = state;
    return (
      <NewPassword
        {...status}
        submit="Change password"
        onCancel={() => onBack()}
        onSubmit={(password) =>
          attempt(async () => {
            const set = await enroll(url, enrollment, password);
            setState({
              step: "done",
              username: set.username,
              note: endedNote(set),
              contentNeedsKey: set.contentNeedsKey,
            });
          })
        }
      />
    );
  }
  const { username, note, contentNeedsKey } = state;
  return (
    <div className="space-y-3" role="status">
      <p className="text-sm">Password changed. Sign in with it. {note}</p>
      <RecoveredDataNote contentNeedsKey={contentNeedsKey} />
      <div className="pref-actions">
        <button type="button" className="primary-button" onClick={() => onBack(username)}>
          Sign In
        </button>
      </div>
    </div>
  );
}

type StepStatus = { busy: boolean; error: Problem };

function EmailStep({
  busy,
  error,
  onSend,
  onCancel,
}: StepStatus & { onSend: (email: string) => void; onCancel: () => void }) {
  const id = useId();
  const [email, setEmail] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSend(email);
  };
  return (
    <form onSubmit={submit} className="space-y-3" aria-label="Recover Your Password">
      <h3 className="text-base font-semibold">Forgot password</h3>
      <p className="text-xs text-muted">Enter the email address of your account to get a code.</p>
      <Field id={`${id}-email`} label="Email Address">
        <input
          id={`${id}-email`}
          type="email"
          className="text-field"
          autoComplete="email"
          required
          // biome-ignore lint/a11y/noAutofocus: the step follows the button the user just pressed
          autoFocus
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
        <button type="submit" className="primary-button" disabled={busy}>
          Email Me a Code
        </button>
      </div>
    </form>
  );
}

function CodeStep({
  url,
  email,
  busy,
  error,
  onVerify,
  onBackStep,
  onCancel,
}: StepStatus & {
  url: string;
  email: string;
  onVerify: (code: string) => void;
  onBackStep: () => void;
  onCancel: () => void;
}) {
  const id = useId();
  const [code, setCode] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onVerify(code);
  };
  return (
    <form onSubmit={submit} className="space-y-3" aria-label="Enter the Code from the Mail">
      <p className="text-sm text-muted" role="status">
        {`We sent a code to ${masked(email)} if it belongs to an account. Enter it below or open the link in the email.`}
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
          onClick={onBackStep}
        >
          Use Another Address
        </button>
        <button type="button" className="secondary-button" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary-button" disabled={busy}>
          Continue
        </button>
      </div>
    </form>
  );
}

/** The new password and its confirmation; a mismatch is caught before anything is sent. */
export function NewPassword({
  busy,
  error,
  submit,
  onSubmit,
  onCancel,
}: StepStatus & { submit: string; onSubmit: (password: string) => void; onCancel?: () => void }) {
  const id = useId();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [mismatch, setMismatch] = useState(false);
  const send = (event: FormEvent) => {
    event.preventDefault();
    const differs = password !== confirm;
    setMismatch(differs);
    if (!differs) onSubmit(password);
  };
  return (
    <form onSubmit={send} className="space-y-3" aria-label="Choose a New Password">
      <Field id={`${id}-password`} label="New Password">
        <input
          id={`${id}-password`}
          type="password"
          className="text-field"
          autoComplete="new-password"
          required
          minLength={MIN_PASSWORD}
          value={password}
          aria-invalid={error?.field === "password" ? true : undefined}
          onChange={(event) => setPassword(event.target.value)}
        />
      </Field>
      <Field id={`${id}-confirm`} label="Repeat the New Password">
        <input
          id={`${id}-confirm`}
          type="password"
          className="text-field"
          autoComplete="new-password"
          required
          minLength={MIN_PASSWORD}
          value={confirm}
          aria-invalid={mismatch ? true : undefined}
          onChange={(event) => setConfirm(event.target.value)}
        />
      </Field>
      <p className="text-xs text-muted">Use at least {MIN_PASSWORD} characters.</p>
      <Failure error={mismatch ? { message: "The passwords do not match." } : error} />
      <div className="pref-actions">
        {onCancel && (
          <button type="button" className="secondary-button" onClick={onCancel}>
            Cancel
          </button>
        )}
        <button type="submit" className="primary-button" disabled={busy}>
          {submit}
        </button>
      </div>
    </form>
  );
}
