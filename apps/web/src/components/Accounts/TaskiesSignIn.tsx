import { useUi } from "@web/components/Shell/ui";
import { AuthError, register, type Setup, setupStatus, signIn } from "@web/sync/auth";
import { type FormEvent, type ReactNode, useEffect, useId, useState } from "react";

type TaskiesSignInProps = {
  url: string;
  /** Called with the session token once signed in. */
  onToken: (token: string) => Promise<void>;
  onCancel: () => void;
  /** Sign-in only (an account that was signed out): no sign-up. */
  again?: boolean;
};

/**
 * Sign in to a Taskies server, or create an account: the first one with the server's setup
 * token (first run), later ones when the server allows sign-up.
 */
export function TaskiesSignIn({ url, onToken, onCancel, again = false }: TaskiesSignInProps) {
  const { run } = useUi();
  const [setup, setSetup] = useState<Setup | null>(null);
  const [creating, setCreating] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [setupToken, setSetupToken] = useState("");
  const [error, setError] = useState<{ message: string; field?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [waitUntil, setWaitUntil] = useState(0);
  const id = useId();

  useEffect(() => {
    let current = true;
    setupStatus(url)
      .then((status) => {
        if (!current) return;
        setSetup(status);
        setCreating(status.needsSetup);
      })
      .catch((caught: unknown) => {
        if (current) setError({ message: describe(caught) });
      });
    return () => {
      current = false;
    };
  }, [url]);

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
      const session = creating
        ? await register(url, {
            username,
            password,
            displayName: displayName || username,
            setupToken,
          })
        : await signIn(url, { username, password });
      await run(() => onToken(session.token));
    } catch (caught) {
      setError({ message: describe(caught), field: (caught as AuthError).field });
      if (caught instanceof AuthError && caught.wait) setWaitUntil(Date.now() + caught.wait * 1000);
    } finally {
      setBusy(false);
    }
  };

  const first = setup?.needsSetup ?? false;
  const canCreate = !again && (first || (setup?.registrationOpen ?? false));
  const invalid = (field: string) => (error?.field === field ? true : undefined);

  return (
    <form onSubmit={submit} className="space-y-3" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`} className="text-sm font-semibold">
        {title(first, creating)}
      </h3>
      {first && (
        <p className="text-xs text-muted">
          This server has no accounts yet. The first one becomes its administrator; enter the setup
          token from the server's configuration.
        </p>
      )}
      <Field id={`${id}-user`} label="User name">
        <input
          id={`${id}-user`}
          className="text-field"
          autoComplete="username"
          required
          value={username}
          aria-invalid={invalid("username")}
          onChange={(event) => setUsername(event.target.value)}
        />
      </Field>
      {creating && (
        <Field id={`${id}-display`} label="Display name">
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
          minLength={creating ? 12 : undefined}
          value={password}
          aria-invalid={invalid("password")}
          onChange={(event) => setPassword(event.target.value)}
        />
      </Field>
      {first && (
        <Field id={`${id}-setup`} label="Setup token">
          <input
            id={`${id}-setup`}
            className="text-field"
            required
            autoComplete="off"
            value={setupToken}
            aria-invalid={invalid("setupToken")}
            onChange={(event) => setSetupToken(event.target.value)}
          />
        </Field>
      )}
      {error && (
        <p role="alert" className="text-sm text-overdue">
          {error.message}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {canCreate && !first && (
          <button
            type="button"
            className="mr-auto text-sm text-accent-text hover:underline"
            onClick={() => setCreating((value) => !value)}
          >
            {creating ? "I have an account" : "Create an account"}
          </button>
        )}
        <button type="button" className="secondary-button" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary-button" disabled={busy || !setup || waitUntil > 0}>
          {creating ? "Create account" : "Sign in"}
        </button>
      </div>
    </form>
  );
}

function title(first: boolean, creating: boolean): string {
  if (first) return "Set up this server";
  return creating ? "Create an account" : "Sign in";
}

/** A labelled field of the form. */
function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div>
      <label htmlFor={id} className="field-label">
        {label}
      </label>
      {children}
    </div>
  );
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong.";
}
