import { EmailSignIn } from "@web/components/Accounts/EmailSignIn";
import { describe, Failure, Field } from "@web/components/Accounts/Field";
import { PasskeySignIn } from "@web/components/Accounts/PasskeySignIn";
import { PasswordRecovery } from "@web/components/Accounts/PasswordRecovery";
import { SecondStep } from "@web/components/Accounts/SecondStep";
import { SignupRequest } from "@web/components/Accounts/SignupRequest";
import { useUi } from "@web/components/Shell/ui";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import { isNative } from "@web/native";
import type { VaultSignIn } from "@web/sync/account-identity";
import {
  AuthError,
  type ExportKeys,
  forwardSession,
  isStep,
  type Method,
  type MfaStep,
  offersForward,
  offersPasskeys,
  type Provider,
  register,
  rememberEmailDevice,
  type Setup,
  type SignIn,
  setupStatus,
  signIn,
  wipe,
} from "@web/sync/auth";
import { useSync } from "@web/sync/hooks";
import {
  flowStore,
  providerAddress,
  providerConflict,
  startOidc,
  webRedirect,
} from "@web/sync/oidc";
import { appRedirect, openExternal } from "@web/sync/return";
import type { Intent } from "@web/sync/signin";
import { supportsSignInKeys } from "@web/sync/webauthn";
import { type FormEvent, type ReactNode, useEffect, useId, useState } from "react";

type TaskiesSignInProps = {
  url: string;
  /** What the session is for, also after a redirect to the provider or a mailed link. */
  intent: Intent;
  /**
   * Called with the session token once signed in, and after a password sign-in with its export
   * keys, which unlock encryption without a prompt (`docs/e2ee.md`, "Password Slot"; after a
   * rekey, rsauth ADR-017, they also wrap the password slot again). The callee zeroes them once
   * used.
   */
  onToken: (token: string, keys?: ExportKeys, signIn?: VaultSignIn) => Promise<void>;
  onCancel: () => void;
  /** Sign-in only (an account that was signed out, a linked app): no sign-up. */
  again?: boolean;
  /** The app the server runs, when not Taskies: it is set up in that app, never here. */
  app?: string;
  /** The Taskies server whose page brings a provider's answer back to the phone apps; `url` when left out. */
  home?: string;
  /** The server's sign-in methods when already known (tests); fetched otherwise. */
  initial?: Setup;
  /** Whether this device can use passkeys; checked when left out (tests). */
  keys?: boolean;
};

type Problem = { message: string; field?: string } | null;

const NO_SETUP_TOKEN = { message: "Enter the setup token first.", field: "setupToken" };

/**
 * A second step under way, how its session finishes the sign-in, and what to drop when it is
 * cancelled (a password sign-in's export key).
 */
type Second = { step: MfaStep; done: (session: SignIn) => Promise<void>; drop?: () => void };

/** Finishes a sign-in once its second step (if any) is done; `drop` forgets what it holds. */
type OnStep = (step: MfaStep, done: (session: SignIn) => Promise<void>, drop?: () => void) => void;

/**
 * Sign in to a Taskies server with the methods it offers (`GET /api/auth/setup`): a password,
 * its OpenID Connect provider ("Sign in with Authelia"), the single sign-on portal in front of it,
 * a code mailed to an address, or a passkey (with a button, or from the username field's autofill). On a
 * first run the setup token makes the first account the server's administrator; later, a
 * password account can be created when the server allows sign-up. Linked Habits and Milestones
 * servers sign in here too: they run the same authentication.
 */
export function TaskiesSignIn(props: TaskiesSignInProps) {
  const connection = useSetup(props.url, props.initial);
  if (connection.setup && props.app && connection.setup.needsSetup) {
    return (
      <div className="space-y-3">
        <StatusNotice tone="error" title="Server Not Set Up">
          {`Create the first account in ${props.app}, then sign in here.`}
        </StatusNotice>
        <Cancel shown onCancel={props.onCancel} />
      </div>
    );
  }
  if (connection.setup) return <SignInForm {...props} setup={connection.setup} />;
  return (
    <div className="space-y-3">
      <h3 className="text-base font-semibold">Sign In</h3>
      <StatusNotice
        tone={connection.problem ? "error" : "loading"}
        title={connection.problem ? "Couldn’t Load Sign-In Options" : "Checking Sign-In Options…"}
      >
        {connection.problem ?? `Connecting to your ${props.app ?? "Taskies"} server.`}
      </StatusNotice>
      {connection.problem && (
        <div className="pref-actions">
          <button type="button" className="secondary-button" onClick={props.onCancel}>
            Cancel
          </button>
          <button type="button" className="primary-button" onClick={connection.retry}>
            Try again
          </button>
        </div>
      )}
    </div>
  );
}

function SignInForm({
  url,
  intent,
  onToken,
  onCancel,
  again = false,
  app,
  home = url,
  setup,
  keys,
}: TaskiesSignInProps & { setup: Setup }) {
  const { run } = useUi();
  const [setupToken, setSetupToken] = useState("");
  const [error, setError] = useState<Problem>(null);
  const [pending, setPending] = useState<{ token: string; signIn: VaultSignIn } | null>(null);
  const [recovering, setRecovering] = useState(false);
  const [returning, setReturning] = useState("");
  const id = useId();
  const [picked, setPicked] = useState<Method | null>(null);
  const [second, setSecond] = useState<Second | null>(null);

  // What a second step holds (a password sign-in's worker and export key) ends with the form and
  // with the page.
  useEffect(() => {
    if (!second?.drop) return;
    const drop = second.drop;
    window.addEventListener("pagehide", drop);
    return () => {
      window.removeEventListener("pagehide", drop);
      drop();
    };
  }, [second]);

  /**
   * Hands the session on, after showing that a new account waits for approval. A pending account
   * cannot use the key vault, so the export keys of its password are zeroed then.
   */
  const finish = async (
    session: SignIn,
    claimed: boolean,
    signIn: VaultSignIn,
    keys?: ExportKeys
  ) => {
    const waits = session.user.pending && !claimed;
    if (waits) {
      if (keys) wipe(keys);
      setPending({ token: session.token, signIn });
      return;
    }
    await run(async () => {
      await onToken(session.token, keys, signIn);
      void rememberEmailDevice(url, session);
    });
  };

  const forward = offersForward(setup, url, isNative() ? undefined : globalThis.location?.origin);
  const { methods, method, form, provider, firstRun, canCreate } = shape(setup, picked, again);
  // Passkeys sign in to existing accounts only, in browsers (the app web views lack WebAuthn).
  const passkeys = offersPasskeys(setup) && !firstRun && supportsSignInKeys(url, keys);
  // A first run sends the setup token along with whichever method signs in.
  const claim = firstRun ? setupToken : undefined;

  if (pending) {
    return (
      <SignupRequest
        server={url}
        token={pending.token}
        method={pending.signIn.method}
        action={
          // A linked app's account signs in again once approved.
          <ContinueButton
            onContinue={
              app ? onCancel : () => run(() => onToken(pending.token, undefined, pending.signIn))
            }
          />
        }
      />
    );
  }

  if (recovering) {
    return (
      <PasswordRecovery
        url={url}
        emailCaptcha={setup.emailCaptcha}
        passwordMinLength={setup.passwordMinLength}
        onBack={(username) => {
          setReturning(username ?? "");
          setRecovering(false);
        }}
      />
    );
  }

  if (second) {
    return (
      <div className="space-y-3">
        <h3 className="text-base font-semibold">Second step</h3>
        <SecondStep
          url={url}
          accessTokenChoice={setup.accessTokenChoice}
          step={second.step}
          onSession={second.done}
          onCancel={() => {
            second.drop?.();
            setSecond(null);
          }}
        />
      </div>
    );
  }

  const onStep: OnStep = (step, done, drop) => setSecond({ step, done, drop });

  const otherMethods = (
    <OtherMethods
      methods={methods}
      current={method}
      onPick={(next) => {
        setError(null);
        setPicked(next);
      }}
    />
  );

  const setupField = firstRun && (
    <SetupField
      id={`${id}-setup`}
      value={setupToken}
      invalid={error?.field === "setupToken"}
      onChange={setSetupToken}
    />
  );

  return (
    <div className="space-y-3">
      <h3 id={`${id}-title`} className="text-base font-semibold">
        {firstRun ? "Set Up This Server" : app ? `Sign In to ${app}` : "Sign In"}
      </h3>
      <Intro setup={setup} passkeys={passkeys} forward={forward} />
      {form !== "password" && setupField}
      {passkeys && (
        <PasskeySignIn
          url={url}
          autofill={form === "password"}
          onSession={(session) => finish(session, false, { method: "passkey" })}
        />
      )}
      {provider && (
        <ProviderButton
          url={url}
          home={home}
          provider={provider}
          intent={intent}
          claim={claim}
          onError={setError}
        />
      )}
      {forward && (
        <ForwardButton
          url={url}
          claim={claim}
          onSession={(session) => finish(session, firstRun, { method: "forward" })}
          onError={setError}
        />
      )}
      {form === "password" && <Failure error={error} />}
      {form === "password" && (
        <PasswordSignIn
          url={url}
          labelledBy={`${id}-title`}
          canCreate={canCreate}
          firstRun={firstRun}
          setupToken={setupToken}
          setupField={setupField}
          setup={setup}
          initialUsername={returning}
          passkeys={passkeys}
          onForgot={() => setRecovering(true)}
          onSession={(session, keys, username) =>
            finish(session, false, { method: "password", username }, keys)
          }
          onStep={onStep}
          onCancel={onCancel}
          otherMethods={otherMethods}
        />
      )}
      {form === "email" && (
        <EmailSignIn
          url={url}
          emailCaptcha={setup.emailCaptcha}
          intent={intent}
          setupToken={claim}
          onSession={(session, claimed, username) =>
            finish(session, claimed, { method: "email", username })
          }
          onStep={onStep}
          onCancel={onCancel}
        />
      )}
      <Cancel shown={form !== "password" && form !== "email"} onCancel={onCancel} />
      {form !== "password" && (
        <>
          <Failure error={error} />
          <div className="flex flex-wrap gap-x-5 empty:hidden">{otherMethods}</div>
        </>
      )}
    </div>
  );
}

/**
 * "Sign in with <provider>": leaves for the provider; the callback page finishes. The apps open the
 * provider in the system browser and stay here until it sends the person back.
 */
function ProviderButton({
  url,
  home,
  provider,
  intent,
  claim,
  onError,
}: {
  url: string;
  home: string;
  provider: Provider;
  intent: Intent;
  claim: string | undefined;
  onError: (problem: Problem) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [away, setAway] = useState(false);
  const address = providerAddress(provider.issuer);
  const sync = useSync();
  const redirect = async () => {
    setBusy(true);
    setAway(false);
    onError(null);
    const sources = (sync?.getState().accounts ?? []).flatMap((account) => {
      if (account.kind !== "taskies") return [];
      const habits = sync?.links.view(account.id)?.server;
      const milestones = sync?.links.milestonesAccount(account.id)?.server;
      return [account.url, ...(habits ? [habits] : []), ...(milestones ? [milestones] : [])];
    });
    if (!isNative() && globalThis.location?.origin) sources.push(globalThis.location.origin);
    const signal = AbortSignal.timeout(5000);
    const conflict = await providerConflict(url, provider, sources, (input, init) =>
      fetch(input, { ...init, signal })
    );
    const problem = conflict
      ? { message: `This sign-in provider and client ID are already used by ${conflict}.` }
      : await leave(url, home, provider, intent, claim);
    onError(problem);
    // The web app stays busy while the browser leaves; the apps wait for the browser to return.
    const native = isNative();
    setBusy(problem === null && !native);
    setAway(problem === null && native);
  };
  return (
    <>
      {address ? (
        <div className="space-y-1">
          <button
            type="button"
            className="secondary-button w-full"
            disabled={busy}
            onClick={redirect}
          >
            {`Sign in with ${provider.name}`}
          </button>
          <p className="text-sm text-muted break-words">{address.host}</p>
        </div>
      ) : (
        <StatusNotice tone="error" title="Provider Unavailable">
          The provider address must use HTTPS or local HTTP.
        </StatusNotice>
      )}
      {away && (
        <p role="status" className="text-xs text-muted">
          {`Finish signing in with ${provider.name} in your browser. Taskies opens again when you are done.`}
        </p>
      )}
    </>
  );
}

/** Signs in as the person the portal in front of the server knows. */
function ForwardButton({
  url,
  claim,
  onSession,
  onError,
}: {
  url: string;
  claim: string | undefined;
  onSession: (session: SignIn) => Promise<void>;
  onError: (problem: Problem) => void;
}) {
  const [busy, setBusy] = useState(false);
  const exchange = async () => {
    if (claim !== undefined && !claim.trim()) {
      onError(NO_SETUP_TOKEN);
      return;
    }
    setBusy(true);
    onError(null);
    try {
      await onSession(await forwardSession(url, claim));
    } catch (caught) {
      onError({ message: describe(caught), field: (caught as AuthError).field });
    } finally {
      setBusy(false);
    }
  };
  return (
    <button type="button" className="secondary-button w-full" disabled={busy} onClick={exchange}>
      Sign in with Single Sign-On
    </button>
  );
}

/** Cancel, for the screens without a form of their own. */
function Cancel({ shown, onCancel }: { shown: boolean; onCancel: () => void }) {
  if (!shown) return null;
  return (
    <div className="pref-actions">
      <button type="button" className="secondary-button" onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}

/** The server's sign-in methods: `initial`, or fetched from `GET /api/auth/setup`. */
function useSetup(url: string, initial: Setup | undefined) {
  const [result, setResult] = useState<{
    url: string;
    attempt: number;
    setup?: Setup;
    problem?: string;
  }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (initial) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
    const fetcher: typeof fetch = (input, init) => fetch(input, { ...init, signal });
    setupStatus(url, fetcher)
      .then((setup) => !controller.signal.aborted && setResult({ url, setup, attempt }))
      .catch((caught: unknown) => {
        if (controller.signal.aborted) return;
        setResult({ url, attempt, problem: describe(caught) });
      });
    return () => controller.abort();
  }, [url, initial, attempt]);
  const answer = result?.url === url && result.attempt === attempt ? result : undefined;
  return {
    setup: initial ?? answer?.setup ?? null,
    problem: answer?.problem,
    retry: () => setAttempt((before) => before + 1),
  };
}

/** What the server needs: its first administrator, or a method this app supports. */
function Intro({
  setup,
  passkeys,
  forward,
}: {
  setup: Setup;
  passkeys: boolean;
  forward: boolean;
}) {
  if (setup.needsSetup) {
    return (
      <p className="text-xs text-muted">
        This server has no administrator yet. The first account to sign in with the setup token from
        the server's configuration becomes its administrator.
      </p>
    );
  }
  const supported =
    passkeys ||
    forward ||
    setup.methods.some((item) => ["password", "oidc", "email"].includes(item));
  if (!supported) {
    return <p className="text-sm text-muted">This server offers no sign-in this app supports.</p>;
  }
  return null;
}

/**
 * Sends the browser to the provider to sign in; the callback page finishes. The apps open the
 * system browser (RFC 8252), which returns to the app (`@web/sync/return`). Returns what went
 * wrong when it cannot leave.
 */
async function leave(
  url: string,
  home: string,
  provider: Provider,
  intent: Intent,
  setupToken: string | undefined
): Promise<Problem> {
  if (setupToken !== undefined && !setupToken.trim()) {
    return NO_SETUP_TOKEN;
  }
  const storage = flowStore();
  if (!storage) return { message: "This browser blocks the storage sign-in needs." };
  const native = isNative();
  try {
    const redirectUri = native ? await appRedirect(home) : webRedirect(window.location.origin);
    const target = await startOidc(url, provider, intent, { storage, redirectUri, setupToken });
    if (native) await openExternal(target.toString());
    else window.location.assign(target.toString());
    return null;
  } catch (caught) {
    return { message: describe(caught) };
  }
}

function SetupField({
  id,
  value,
  invalid,
  onChange,
}: {
  id: string;
  value: string;
  invalid: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <Field id={id} label="Setup Token">
      <input
        id={id}
        className="text-field"
        required
        autoComplete="off"
        value={value}
        aria-invalid={invalid ? true : undefined}
        onChange={(event) => onChange(event.target.value)}
      />
    </Field>
  );
}

/** The form for a password: sign in, or create an account (the first one with the setup token). */
function PasswordSignIn({
  url,
  labelledBy,
  canCreate,
  firstRun,
  setupToken,
  setupField,
  setup,
  initialUsername,
  passkeys,
  onForgot,
  onSession,
  onStep,
  onCancel,
  otherMethods,
}: {
  url: string;
  labelledBy: string;
  canCreate: boolean;
  firstRun: boolean;
  setupToken: string;
  setupField: ReactNode;
  setup: Setup;
  initialUsername: string;
  /** The browser may offer passkeys in the username field's autofill. */
  passkeys: boolean;
  onForgot: () => void;
  /** The session, with the export keys of the password (zeroed by whoever uses them). */
  onSession: (session: SignIn, keys: ExportKeys, username: string) => Promise<void>;
  /** The account needs a second step after the password. */
  onStep: OnStep;
  onCancel: () => void;
  otherMethods: ReactNode;
}) {
  const id = useId();
  const [creating, setCreating] = useState(firstRun);
  const [username, setUsername] = useState(initialUsername);
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [error, setError] = useState<Problem>(null);
  const [busy, setBusy] = useState(false);
  const [waitUntil, setWaitUntil] = useState(0);

  useEffect(() => setCreating(firstRun), [firstRun]);

  useEffect(() => {
    if (!waitUntil) return;
    const timer = setTimeout(() => setWaitUntil(0), Math.max(0, waitUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [waitUntil]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const signed = creating
        ? await register(url, {
            username,
            password,
            displayName: displayName || username,
            setupToken,
            passwordMinLength: setup.passwordMinLength,
          })
        : await signIn(url, { username, password, setup });
      const { outcome, exportKey, next, rekey } = signed;
      if (isStep(outcome)) {
        // A rekey the sign-in asked for runs with the step's session (rsauth ADR-017).
        onStep(
          outcome,
          async (session) =>
            onSession(session, { exportKey, next: await rekey?.run(session.token) }, username),
          () => {
            exportKey.fill(0);
            rekey?.drop();
          }
        );
      } else await onSession(outcome, { exportKey, next }, username);
    } catch (caught) {
      setError({ message: describe(caught), field: (caught as AuthError).field });
      if (caught instanceof AuthError && caught.wait) setWaitUntil(Date.now() + caught.wait * 1000);
    } finally {
      setBusy(false);
    }
  };

  const invalid = (field: string) => (error?.field === field ? true : undefined);

  return (
    <form onSubmit={submit} className="space-y-3" aria-labelledby={labelledBy}>
      <Field id={`${id}-user`} label="User Name">
        <input
          id={`${id}-user`}
          className="text-field"
          autoComplete={passkeys && !creating ? "username webauthn" : "username"}
          required
          value={username}
          aria-invalid={invalid("username")}
          onChange={(event) => setUsername(event.target.value)}
        />
      </Field>
      {creating && (
        <Field id={`${id}-display`} label="Display Name">
          <input
            id={`${id}-display`}
            className="text-field"
            autoComplete="name"
            value={displayName}
            aria-invalid={invalid("displayName")}
            onChange={(event) => setDisplayName(event.target.value)}
          />
        </Field>
      )}
      <Field id={`${id}-password`} label="Password">
        <input
          id={`${id}-password`}
          type="password"
          className="text-field"
          autoComplete={creating ? "new-password" : "current-password"}
          required
          minLength={creating ? setup.passwordMinLength : undefined}
          value={password}
          aria-invalid={invalid("password")}
          onChange={(event) => setPassword(event.target.value)}
        />
      </Field>
      {creating && setupField}
      {setup.passwordRecovery && !creating && (
        <div className="flex justify-end">
          <button type="button" className={SIGN_IN_LINK} onClick={onForgot}>
            Forgot password?
          </button>
        </div>
      )}
      <Failure error={error} />
      <div className="pref-actions">
        <button type="button" className="secondary-button" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary-button" disabled={busy || waitUntil > 0}>
          {busy
            ? creating
              ? "Creating account…"
              : "Signing in…"
            : creating
              ? "Create Account"
              : "Sign In"}
        </button>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-x-6 border-t border-line pt-2 empty:hidden sm:justify-start">
        {canCreate && !firstRun && (
          <button type="button" className={SIGN_IN_LINK} onClick={() => setCreating(!creating)}>
            {creating ? "I have an account" : "Create an account"}
          </button>
        )}
        {otherMethods}
      </div>
    </form>
  );
}

/** Continues to the account once its notice was read. */
function ContinueButton({ onContinue }: { onContinue: () => void }) {
  return (
    <button type="button" className="primary-button" onClick={onContinue}>
      Continue
    </button>
  );
}

const SIGN_IN_LINK =
  "inline-flex min-h-8 items-center text-sm font-medium text-accent-text underline-offset-4 hover:underline pointer-coarse:min-h-11";

/** Links to the server's other forms: a password or an email code. */
function OtherMethods({
  methods,
  current,
  onPick,
}: {
  methods: string[];
  current: Method;
  onPick: (method: Method) => void;
}) {
  const others = methods.filter(
    (other): other is "password" | "email" =>
      other !== current && (other === "password" || other === "email")
  );
  return others.map((other) => (
    <button key={other} type="button" className={SIGN_IN_LINK} onClick={() => onPick(other)}>
      {other === "email" ? "Sign in with an email code instead" : "Use a password instead"}
    </button>
  ));
}

/** What the screen offers for the server's answer and the method the person picked. */
function shape(setup: Setup, picked: Method | null, again: boolean) {
  const methods = setup.methods;
  const method = picked ?? first(setup);
  const firstRun = setup.needsSetup && !again;
  return {
    methods,
    method,
    /** The selected form, if the server offers it. */
    form: methods.includes(method) ? method : null,
    provider: methods.includes("oidc") ? setup.oidc : undefined,
    firstRun,
    canCreate: !again && (firstRun || setup.registration !== "off"),
  };
}

/** The form a sign-in starts with: a password where offered, then email, then the provider. */
function first(setup: Setup): Method {
  if (setup.methods.includes("password")) return "password";
  if (setup.methods.includes("email")) return "email";
  return "oidc";
}
