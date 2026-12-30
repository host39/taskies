import { EarlierMail } from "@web/components/Accounts/EarlierMail";
import { CodeServer, describe, Failure, Field } from "@web/components/Accounts/Field";
import { useNow } from "@web/components/Time/useNow";
import {
  AuthError,
  endedNote,
  forgotPassword,
  MAIL_RESEND_DELAY,
  type MailDelivery,
  mailCaptcha,
  resetPassword,
  trackMail,
} from "@web/sync/auth";
import { masked } from "@web/sync/email";
import { finishRecovery, forget, type RecoveryEnrollment, remember } from "@web/sync/recovery";
import { browserStore } from "@web/sync/signin";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";

type Problem = { message: string; field?: string } | null;

type Step =
  | { step: "email" }
  | { step: "code"; email: string; delivery: MailDelivery; previous?: MailDelivery }
  | { step: "password"; redeemed: RecoveryEnrollment }
  | { step: "done"; username: string; note: string; contentNeedsKey: boolean };

type PasswordRecoveryProps = {
  url: string;
  passwordMinLength: number;
  emailCaptcha: boolean;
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
export function PasswordRecovery({
  url,
  passwordMinLength,
  emailCaptcha,
  onBack,
  initial,
}: PasswordRecoveryProps) {
  const [state, setState] = useState<Step>(initial ?? { step: "email" });
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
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
      setError({
        message: describe(caught),
        field:
          caught instanceof AuthError && caught.code === "INVALID_CODE"
            ? "code"
            : (caught as AuthError)?.field,
      });
      if (caught instanceof AuthError && caught.wait) setWaitUntil(Date.now() + caught.wait * 1000);
    } finally {
      setBusy(false);
    }
  };

  const status = { busy: busy || waitUntil > 0, error };

  const sendCode = async (address: string) => {
    setSending(true);
    await attempt(async () => {
      const email = address.trim();
      const captcha = await mailCaptcha(url, emailCaptcha);
      const result = await forgotPassword(url, { email, captcha });
      const delivery = trackMail(result);
      const storage = browserStore("local");
      if (storage) remember(storage, { server: url, email }, result.expiresInSecs, delivery.sentAt);
      setState({
        step: "code",
        email,
        delivery,
        previous: state.step === "code" && state.email === email ? state.delivery : undefined,
      });
    });
    setSending(false);
  };

  const sendLabel = emailCaptcha ? "Checking and Sending…" : "Sending Email…";

  if (state.step === "email") {
    return (
      <EmailStep
        {...status}
        pending={busy}
        sending={sending ? sendLabel : undefined}
        onCancel={() => onBack()}
        onSend={sendCode}
      />
    );
  }
  if (state.step === "code") {
    const { email, delivery, previous } = state;
    return (
      <CodeStep
        key={delivery.sentAt}
        {...status}
        pending={busy}
        url={url}
        email={email}
        delivery={delivery}
        previous={previous}
        sending={sending ? sendLabel : undefined}
        onResend={() => sendCode(email)}
        onCancel={() => onBack()}
        onBackStep={() => {
          setError(null);
          setState({ step: "email" });
        }}
        onVerify={(code, request) =>
          attempt(async () => {
            const redeemed = await resetPassword(url, { email, code, request });
            const storage = browserStore("local");
            if (storage) forget(storage);
            setState({ step: "password", redeemed });
          })
        }
      />
    );
  }
  if (state.step === "password") {
    const { redeemed } = state;
    return (
      <NewPassword
        passwordMinLength={passwordMinLength}
        {...status}
        submit="Change password"
        onCancel={() => onBack()}
        onSubmit={(password) =>
          attempt(async () => {
            const set = await finishRecovery(url, redeemed, password, undefined, passwordMinLength);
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
  pending,
  busy,
  error,
  sending,
  onSend,
  onCancel,
}: StepStatus & {
  pending: boolean;
  sending?: string;
  onSend: (email: string) => void;
  onCancel: () => void;
}) {
  const id = useId();
  const [email, setEmail] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!busy) onSend(email);
  };
  return (
    <form onSubmit={submit} className="space-y-3" aria-label="Recover Your Password">
      <h3 className="text-base font-semibold">Recover Your Password</h3>
      <p className="text-xs text-muted">Enter your verified account email address.</p>
      <Field id={`${id}-email`} label="Email Address">
        <input
          id={`${id}-email`}
          type="email"
          className="text-field"
          autoComplete="email"
          required
          // biome-ignore lint/a11y/noAutofocus: the step follows the button the user just pressed
          autoFocus
          readOnly={pending}
          value={email}
          aria-invalid={error?.field === "email" ? true : undefined}
          onChange={(event) => setEmail(event.target.value)}
        />
      </Field>
      <Failure error={error} />
      <div className="pref-actions">
        <button type="button" className="secondary-button" onClick={onCancel} disabled={pending}>
          Back to Sign In
        </button>
        <button type="submit" className="primary-button" disabled={busy}>
          {sending ?? "Send Recovery Email"}
        </button>
      </div>
    </form>
  );
}

function CodeStep({
  url,
  email,
  delivery,
  previous,
  pending,
  busy,
  onResend,
  error,
  sending,
  onVerify,
  onBackStep,
  onCancel,
}: StepStatus & {
  url: string;
  email: string;
  delivery: MailDelivery;
  previous?: MailDelivery;
  pending: boolean;
  sending?: string;
  onResend: () => void;
  onVerify: (code: string, request: string) => void;
  onBackStep: () => void;
  onCancel: () => void;
}) {
  const id = useId();
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  const [code, setCode] = useState("");
  const [earlier, setEarlier] = useState(false);
  const selected = earlier ? (previous ?? delivery) : delivery;
  const { sentAt } = delivery;
  const { expiresAt } = selected;
  const clock = Math.max(sentAt, useNow());
  const resend = Math.max(0, Math.ceil((sentAt + MAIL_RESEND_DELAY - clock) / 1000));
  const minutes = Math.max(0, Math.ceil((expiresAt - clock) / 60_000));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    // A background tab may wake up with its timer still showing an old value.
    if (busy || Date.now() >= expiresAt) return;
    setCode("");
    onVerify(code, selected.request);
  };
  return (
    <form onSubmit={submit} className="space-y-3" aria-labelledby={id}>
      <h3 id={id} ref={title} tabIndex={-1} className="text-base font-semibold">
        Check Your Email
      </h3>
      <p className="text-sm text-muted">
        {`If the address is eligible, you'll receive a recovery code and link at ${masked(email)}. Enter the code or open the link in your email.`}
      </p>
      <p className="text-sm" role="status">
        {minutes
          ? `The code expires in about ${minutes} min.`
          : "The code has expired. Request a new email."}
      </p>
      <Field id={`${id}-code`} label="Recovery Code">
        <input
          id={`${id}-code`}
          className="text-field font-mono uppercase tracking-widest"
          autoComplete="one-time-code"
          disabled={pending || !minutes}
          required
          placeholder="ABCD-EFGH"
          maxLength={16}
          value={code}
          aria-invalid={error?.field === "code" ? true : undefined}
          onChange={(event) => setCode(event.target.value)}
        />
      </Field>
      {previous && <EarlierMail checked={earlier} disabled={pending} onChange={setEarlier} />}
      <CodeServer url={url} />
      <Failure error={error} />
      <div className="pref-actions">
        <button
          type="button"
          className="pref-text-button justify-center sm:mr-auto"
          disabled={pending}
          onClick={onBackStep}
        >
          Use Another Address
        </button>
        <button type="button" className="secondary-button" onClick={onCancel} disabled={pending}>
          Back to Sign In
        </button>
        <button
          type="button"
          className="secondary-button"
          onClick={onResend}
          disabled={busy || resend > 0}
        >
          {sending ?? (resend ? `Resend in ${resend}s` : "Resend Email")}
        </button>
        <button type="submit" className="primary-button" disabled={busy || !minutes}>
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
  passwordMinLength,
}: StepStatus & {
  submit: string;
  onSubmit: (password: string) => void;
  onCancel?: () => void;
  passwordMinLength?: number;
}) {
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
          minLength={passwordMinLength}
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
          minLength={passwordMinLength}
          value={confirm}
          aria-invalid={mismatch ? true : undefined}
          onChange={(event) => setConfirm(event.target.value)}
        />
      </Field>
      {passwordMinLength !== undefined && (
        <p className="text-xs text-muted">Use at least {passwordMinLength} characters.</p>
      )}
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
