import { EarlierMail } from "@web/components/Accounts/EarlierMail";
import { CodeServer, describe, Failure, Field } from "@web/components/Accounts/Field";
import { useNow } from "@web/components/Time/useNow";
import {
  AuthError,
  claimSetup,
  emailStart,
  emailVerify,
  isStep,
  MAIL_RESEND_DELAY,
  type MailDelivery,
  type MfaStep,
  mailCaptcha,
  type SignIn,
  trackMail,
} from "@web/sync/auth";
import { forget, remember } from "@web/sync/email";
import { browserStore, type Intent } from "@web/sync/signin";
import { type FormEvent, useEffect, useId, useState } from "react";

type Problem = { message: string; field?: string } | null;
type Mail = { delivery: MailDelivery; previous?: MailDelivery };

type EmailSignInProps = {
  url: string;
  intent: Intent;
  emailCaptcha: boolean;
  setupToken?: string;
  onSession: (session: SignIn, claimed: boolean, email: string) => Promise<void>;
  onStep: (step: MfaStep, done: (session: SignIn) => Promise<void>) => void;
  onCancel: () => void;
  initial?: { email: string; delivery: MailDelivery };
};

export function EmailSignIn({
  url,
  intent,
  emailCaptcha,
  setupToken,
  onSession,
  onStep,
  onCancel,
  initial,
}: EmailSignInProps) {
  const id = useId();
  const [email, setEmail] = useState(initial?.email ?? "");
  const [sent, setSent] = useState<Mail | null>(initial ?? null);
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
      setError({ message: describe(caught), field: (caught as AuthError).field });
      if (caught instanceof AuthError && caught.wait) setWaitUntil(Date.now() + caught.wait * 1000);
    } finally {
      setBusy(false);
    }
  };

  const send = async () => {
    if (busy || waitUntil > 0) return;
    if (setupToken !== undefined && !setupToken.trim()) {
      setError({ message: "Enter the setup token first.", field: "setupToken" });
      return;
    }
    setSending(true);
    await attempt(async () => {
      const captcha = await mailCaptcha(url, emailCaptcha);
      const result = await emailStart(url, { email, captcha });
      const delivery = trackMail(result);
      const storage = browserStore("local");
      if (storage) {
        remember(
          storage,
          { server: url, email: email.trim(), intent, setup: setupToken !== undefined },
          result.expiresInSecs,
          delivery.sentAt
        );
      }
      setSent((previous) => ({ delivery, previous: previous?.delivery }));
    });
    setSending(false);
  };

  const verify = (code: string, request: string) =>
    attempt(async () => {
      const outcome = await emailVerify(url, { email, code, request });
      const storage = browserStore("local");
      if (storage) forget(storage);
      const done = async (session: SignIn) => {
        const claimed = setupToken !== undefined;
        if (claimed) await claimSetup(url, "email", session.token, setupToken);
        await onSession(session, claimed, email);
      };
      if (isStep(outcome)) onStep(outcome, done);
      else await done(outcome);
    });

  const disabled = busy || waitUntil > 0;
  const sendLabel = emailCaptcha ? "Checking and Sending…" : "Sending Email…";
  if (sent) {
    return (
      <EmailCodeForm
        key={sent.delivery.request}
        {...sent}
        url={url}
        email={email}
        busy={disabled}
        error={error}
        sending={sending ? sendLabel : undefined}
        onVerify={verify}
        onResend={send}
        onCancel={onCancel}
        onBack={() => {
          setSent(null);
          setError(null);
        }}
      />
    );
  }
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
      className="space-y-3"
      aria-label="Sign In with an Email Code"
    >
      <Field id={`${id}-email`} label="Email Address">
        <input
          id={`${id}-email`}
          type="email"
          className="text-field"
          autoComplete="email"
          required
          value={email}
          readOnly={busy}
          aria-invalid={error?.field === "email" ? true : undefined}
          onChange={(event) => setEmail(event.target.value)}
        />
      </Field>
      <Failure error={error} />
      <div className="pref-actions">
        <button type="button" className="secondary-button" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
        <button type="submit" className="primary-button" disabled={disabled}>
          {sending ? sendLabel : "Email Me a Code"}
        </button>
      </div>
    </form>
  );
}

function EmailCodeForm({
  url,
  email,
  delivery,
  previous,
  busy,
  error,
  sending,
  onVerify,
  onResend,
  onCancel,
  onBack,
}: Mail & {
  url: string;
  email: string;
  busy: boolean;
  error: Problem;
  sending?: string;
  onVerify: (code: string, request: string) => Promise<void>;
  onResend: () => Promise<void>;
  onCancel: () => void;
  onBack: () => void;
}) {
  const id = useId();
  const now = useNow();
  const [code, setCode] = useState("");
  const [earlier, setEarlier] = useState(false);
  const selected = earlier ? (previous ?? delivery) : delivery;
  const expired = now >= selected.expiresAt;
  const resend = Math.max(0, Math.ceil((delivery.sentAt + MAIL_RESEND_DELAY - now) / 1000));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy || Date.now() >= selected.expiresAt) return;
    void onVerify(code, selected.request);
  };
  return (
    <form onSubmit={submit} className="space-y-3" aria-label="Enter the Code from the Mail">
      <p className="text-sm text-muted" role="status">
        {expired ? (
          "The code expired. Request a new email."
        ) : (
          <>
            If {email.trim()} can sign in here, a code is on its way. Type it below, or open the
            link in the mail in this browser.
          </>
        )}
      </p>
      <Field id={`${id}-code`} label="Code">
        <input
          id={`${id}-code`}
          className="text-field font-mono uppercase tracking-widest"
          autoComplete="one-time-code"
          // biome-ignore lint/a11y/noAutofocus: the code step follows the address the user just sent
          autoFocus
          required
          disabled={busy || expired}
          placeholder="ABCD-EFGH"
          maxLength={16}
          value={code}
          aria-invalid={error ? true : undefined}
          onChange={(event) => setCode(event.target.value)}
        />
      </Field>
      {previous && <EarlierMail checked={earlier} disabled={busy} onChange={setEarlier} />}
      <CodeServer url={url} />
      <Failure error={error} />
      <div className="pref-actions">
        <button
          type="button"
          className="pref-text-button justify-center sm:mr-auto"
          disabled={busy}
          onClick={onBack}
        >
          Use Another Address
        </button>
        <button type="button" className="secondary-button" onClick={onCancel}>
          Cancel
        </button>
        <button
          type="button"
          className="secondary-button"
          disabled={busy || resend > 0}
          onClick={() => void onResend()}
        >
          {sending ?? (resend ? `Resend in ${resend}s` : "Resend Email")}
        </button>
        <button type="submit" className="primary-button" disabled={busy || expired}>
          Sign In
        </button>
      </div>
    </form>
  );
}
