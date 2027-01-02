import { FactorTokens } from "@web/components/Accounts/FactorTokens";
import { describe, Failure, Field } from "@web/components/Accounts/Field";
import { AuthenticatorLink } from "@web/components/Accounts/QrCode";
import {
  type AccessTokenChoice,
  AuthError,
  confirmCode,
  expired,
  keyOptions,
  type MfaStep,
  type SignIn,
  setupStatus,
  startTotp,
  type TotpSetup,
  verifyCode,
  verifyKey,
} from "@web/sync/auth";
import { signInKey, supportsSignInKeys } from "@web/sync/webauthn";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";

type SecondStepProps = {
  url: string;
  step: MfaStep;
  /** Called with the session once the second factor passed. */
  onSession: (session: SignIn) => Promise<void>;
  /** Back to the first step: the challenge is dropped. */
  onCancel: () => void;
  /** Whether security keys can be used here; checked when left out (tests). */
  keys?: boolean;
  /** The new authenticator's secret when already known (tests); fetched otherwise. */
  setup?: TotpSetup;
  accessTokenChoice?: boolean;
};

type Problem = { message: string } | null;

const EXPIRED = "This step timed out. Start over and sign in again.";

/**
 * The second sign-in step of an account with two-factor authentication: a code from the
 * authenticator app, a security key, or a recovery code. An account whose role needs a factor and
 * has none sets up an authenticator app here first.
 */
export function SecondStep({
  url,
  step,
  onSession,
  onCancel,
  keys,
  setup,
  accessTokenChoice,
}: SecondStepProps) {
  const [error, setError] = useState<Problem>(null);
  const [busy, setBusy] = useState(false);
  const [waitUntil, setWaitUntil] = useState(0);

  useEffect(() => {
    if (!waitUntil) return;
    const timer = setTimeout(() => setWaitUntil(0), Math.max(0, waitUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [waitUntil]);

  /** Runs one attempt; a lockout keeps the buttons off for the server's wait. */
  const attempt = async (action: () => Promise<SignIn>) => {
    if (expired(step)) {
      setError({ message: EXPIRED });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const session = await action();
      await onSession(session);
    } catch (caught) {
      setError({ message: describe(caught) });
      if (caught instanceof AuthError && caught.wait) setWaitUntil(Date.now() + caught.wait * 1000);
    } finally {
      setBusy(false);
    }
  };

  const blocked = busy || waitUntil > 0;
  const shared = { error, blocked, onCancel };

  if (step.status === "mfa_enrollment_required") {
    return (
      <Enrollment
        url={url}
        challenge={step.challenge}
        initial={setup}
        accessTokenChoice={accessTokenChoice}
        onError={setError}
        onCode={(code, tokens) =>
          attempt(() => confirmCode(url, step.challenge, code, undefined, tokens))
        }
        {...shared}
      />
    );
  }
  return (
    <Verify
      step={step}
      keys={supportsSignInKeys(url, keys)}
      onCode={(code) => attempt(() => verifyCode(url, step.challenge, code))}
      onKey={() =>
        attempt(async () => {
          const options = await keyOptions(url, step.challenge);
          return verifyKey(url, step.challenge, await signInKey(options));
        })
      }
      {...shared}
    />
  );
}

export type Shared = {
  error: Problem;
  blocked: boolean;
  onCancel: () => void;
};

/** A code, a security key, or a recovery code, as the account offers them. */
function Verify({
  step,
  keys,
  error,
  blocked,
  onCode,
  onKey,
  onCancel,
}: Shared & {
  step: MfaStep;
  keys: boolean;
  onCode: (code: string) => Promise<void>;
  onKey: () => Promise<void>;
}) {
  const totp = step.factors.includes("totp");
  const key = keys && step.factors.includes("webauthn");
  const recovery = step.factors.includes("recovery_code");
  const [useRecovery, setUseRecovery] = useState(!totp && !key && recovery);
  const asks = useRecovery ? recovery : totp;

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted">
        {useRecovery
          ? "Enter one of the recovery codes you saved. Each works once."
          : totp
            ? "Enter the code from your authenticator app."
            : "Use your security key to finish signing in."}
      </p>
      {asks ? (
        <CodeForm
          key={useRecovery ? "recovery" : "totp"}
          recovery={useRecovery}
          error={error}
          blocked={blocked}
          onCode={onCode}
          onCancel={onCancel}
        />
      ) : (
        <>
          <Failure error={error} />
          {!key && (
            <p className="text-sm">
              This account's second factor cannot be used on this device. Use a browser with
              security keys, or a recovery code.
            </p>
          )}
        </>
      )}
      {key && (
        <button
          type="button"
          className={asks ? "secondary-button w-full" : "primary-button w-full"}
          disabled={blocked}
          onClick={() => void onKey()}
        >
          Use a Security Key
        </button>
      )}
      <p className="flex flex-col gap-1 sm:flex-row sm:flex-wrap">
        {recovery && !useRecovery && (
          <button
            type="button"
            className="pref-text-button justify-center"
            onClick={() => setUseRecovery(true)}
          >
            Use a Recovery Code
          </button>
        )}
        {useRecovery && totp && (
          <button
            type="button"
            className="pref-text-button justify-center"
            onClick={() => setUseRecovery(false)}
          >
            Use the Authenticator App
          </button>
        )}
      </p>
      {!asks && (
        <div className="pref-actions">
          <button type="button" className="secondary-button" disabled={blocked} onClick={onCancel}>
            Start Over
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * The code field: six digits from the app, or a recovery code (`ABCDE-FGHJK`). Settings reuse it
 * for the factor a change asks for, with their own labels.
 */
export function CodeForm({
  recovery,
  error,
  blocked,
  onCode,
  onCancel,
  confirm = false,
  confirmDisabled = false,
  label = "Second sign-in step",
  cancel = "Start Over",
}: Shared & {
  recovery: boolean;
  onCode: (code: string) => Promise<void>;
  /** Confirms a new authenticator instead of signing in with one. */
  confirm?: boolean;
  confirmDisabled?: boolean;
  /** The form's accessible name. */
  label?: string;
  /** The cancel button's text. */
  cancel?: string;
}) {
  const id = useId();
  const [code, setCode] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (blocked || confirmDisabled) return;
    void onCode(code);
  };
  return (
    <form onSubmit={submit} className="space-y-3" aria-label={label}>
      <Field id={`${id}-code`} label={recovery ? "Recovery code" : "Code"}>
        {recovery ? (
          <input
            id={`${id}-code`}
            className="text-field font-mono uppercase tracking-widest"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            // biome-ignore lint/a11y/noAutofocus: the field replaces the one the user just left
            autoFocus
            required
            placeholder="ABCDE-FGHJK"
            maxLength={32}
            value={code}
            aria-invalid={error ? true : undefined}
            onChange={(event) => setCode(event.target.value)}
          />
        ) : (
          <input
            id={`${id}-code`}
            className="text-field font-mono tracking-widest"
            inputMode="numeric"
            pattern="[0-9 ]*"
            autoComplete="one-time-code"
            // biome-ignore lint/a11y/noAutofocus: the step follows the password the user just sent
            autoFocus
            required
            placeholder="123456"
            maxLength={7}
            value={code}
            aria-invalid={error ? true : undefined}
            onChange={(event) => setCode(event.target.value)}
          />
        )}
      </Field>
      <Failure error={error} />
      <div className="pref-actions">
        <button type="button" className="secondary-button" disabled={blocked} onClick={onCancel}>
          {cancel}
        </button>
        <button type="submit" className="primary-button" disabled={blocked || confirmDisabled}>
          {confirm ? "Confirm" : "Verify"}
        </button>
      </div>
    </form>
  );
}

/** Sets up the authenticator app the account's role requires, then signs in with its code. */
function Enrollment({
  url,
  challenge,
  initial,
  accessTokenChoice,
  error,
  blocked,
  onError,
  onCode,
  onCancel,
}: Shared & {
  url: string;
  challenge: string;
  initial?: TotpSetup;
  accessTokenChoice?: boolean;
  onError: (problem: Problem) => void;
  onCode: (code: string, tokens?: AccessTokenChoice) => Promise<void>;
}) {
  const [setup, setSetup] = useState<TotpSetup | null>(initial ?? null);
  const [policy, setPolicy] = useState(accessTokenChoice);
  const [tokens, setTokens] = useState<AccessTokenChoice>();
  // Each start makes a new secret, so the screen starts one once.
  const started = useRef(initial !== undefined);

  useEffect(() => {
    if (accessTokenChoice !== undefined) return;
    let active = true;
    setupStatus(url).then(
      (settings) => {
        if (active) setPolicy(settings.accessTokenChoice);
      },
      (error: unknown) => {
        if (active) onError({ message: describe(error) });
      }
    );
    return () => {
      active = false;
    };
  }, [accessTokenChoice, url, onError]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    startTotp(url, challenge)
      .then(setSetup)
      .catch((caught: unknown) => onError({ message: describe(caught) }));
  }, [url, challenge, onError]);

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted">
        This account needs an authenticator app. Scan the code or add the key below to the app, then
        enter the code it shows.
      </p>
      {setup ? (
        <>
          <AuthenticatorLink uri={setup.uri} />
          <div>
            <p className="field-label">Setup key</p>
            <p className="select-all break-all font-mono text-sm tracking-widest">
              {grouped(setup.secret)}
            </p>
          </div>
          {policy !== undefined && (
            <FactorTokens asks={policy} choice={tokens} onChoice={setTokens} />
          )}
          <CodeForm
            recovery={false}
            confirm
            error={error}
            blocked={blocked}
            confirmDisabled={policy === undefined || (policy && !tokens)}
            onCode={(code) => onCode(code, policy ? tokens : undefined)}
            onCancel={onCancel}
          />
        </>
      ) : (
        <>
          <Failure error={error} />
          <div className="pref-actions">
            <button
              type="button"
              className="secondary-button"
              disabled={blocked}
              onClick={onCancel}
            >
              Start Over
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** A base32 secret in groups of four, easier to type. */
export function grouped(secret: string): string {
  return secret.replace(/(.{4})(?=.)/g, "$1 ");
}
