import { NewPassword, RecoveredDataNote } from "@web/components/Accounts/PasswordRecovery";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import { isNative } from "@web/native";
import { AuthPanel } from "@web/routes/auth/callback";
import { settingsPath } from "@web/routes/path";
import { AuthError, endedNote, setupStatus } from "@web/sync/auth";
import { mailLink, masked, sameMailServer } from "@web/sync/email";
import { type RecoveryEnrollment, recover, type Waiting, waiting } from "@web/sync/recovery";
import { browserStore, host } from "@web/sync/signin";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";

type Target = { server: string; email?: string; passwordMinLength?: number };

export type RecoverState =
  | { step: "loading" }
  | { step: "ready"; waiting: Target }
  | { step: "busy"; waiting: Target }
  | { step: "done"; username: string; note: string; contentNeedsKey: boolean }
  | { step: "failed"; message: string; retry?: boolean };

/**
 * The page of the mailed recovery link (`AUTH_PASSWORD_RECOVERY_URL`, `/auth/recover#token=...`).
 * Mail scanners open links before people do, so it never redeems the token on load: it takes the
 * token out of the address bar and waits for the new password. A stored request selects its
 * original server. Without one, only this web origin can receive the token.
 */
export default function RecoverPage() {
  const link = useRef<ReturnType<typeof landing> | null>(null);
  const held = useRef<{ redeemed?: RecoveryEnrollment }>({});
  const [state, setState] = useState<RecoverState>({ step: "loading" });
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (state.step !== "loading") return;
    link.current ??= landing(window.location);
    window.history.replaceState(null, "", window.location.pathname);
    const storage = browserStore("local");
    let active = true;
    const { token, server, origin } = link.current;
    void read(token, storage ? waiting(storage) : null, server, origin).then((next) => {
      if (active) setState(next);
    });
    return () => {
      active = false;
    };
  }, [state.step]);

  const submit = async (password: string) => {
    if (state.step !== "ready" || !link.current?.token) return;
    const found = state.waiting;
    setState({ step: "busy", waiting: found });
    setError(null);
    try {
      const set = await recover(
        found.server,
        link.current.token,
        password,
        held.current,
        undefined,
        found.passwordMinLength
      );
      link.current = null;
      setState({
        step: "done",
        username: set.username,
        note: endedNote(set),
        contentNeedsKey: set.contentNeedsKey,
      });
    } catch (caught) {
      if (caught instanceof AuthError && caught.code === "INVALID_CODE") {
        setState({ step: "failed", message: failure(caught) });
        return;
      }
      setError(failure(caught));
      setState({ step: "ready", waiting: found });
    }
  };

  return (
    <RecoverView
      state={state}
      error={error}
      onSubmit={submit}
      onRetry={() => setState({ step: "loading" })}
    />
  );
}

function landing(location: Location) {
  // Taskies mail adds the sender explicitly. A legacy link without it still needs a
  // pending request, even though mailLink defaults a missing sender to this origin.
  const explicit = new URLSearchParams(location.search).has("server");
  const origin = explicit && !isNative() ? location.origin : null;
  const { token, server } = mailLink(location);
  const unique = new URLSearchParams(location.hash.slice(1)).getAll("token").length === 1;
  return { token: unique ? token : null, server, origin };
}

/** What the page can do with the token and the recovery this browser waits for. */
export async function read(
  token: string | null,
  found: Waiting | null,
  sender: string | null,
  origin: string | null = null
): Promise<RecoverState> {
  if (!token) return { step: "failed", message: "This recovery link is incomplete." };
  if (!found) {
    if (origin && sender === origin) {
      // Never derive a destination from the mail. Only check the local API, without proof.
      try {
        const setup = await setupStatus(origin);
        if (setup.passwordRecovery && !setup.needsSetup) {
          return {
            step: "ready",
            waiting: { server: origin, passwordMinLength: setup.passwordMinLength },
          };
        }
        return { step: "failed", message: "Password recovery is unavailable on this server." };
      } catch {
        return {
          step: "failed",
          message: "Could not check password recovery on this server.",
          retry: true,
        };
      }
    }
    return {
      step: "failed",
      message:
        "This browser did not ask for this link, or it expired. Open it in the browser where you asked for it, or type the code from the mail there.",
    };
  }
  if (!sameMailServer(found.server, sender)) {
    return {
      step: "failed",
      message:
        "This link is for a different server. Open the link for this server or use the code from your email.",
    };
  }
  return { step: "ready", waiting: found };
}

/** What a failed attempt says. */
export function failure(error: unknown): string {
  if (error instanceof AuthError && error.code === "INVALID_CODE") {
    return "This link is used, expired, or unknown. Ask for a new one.";
  }
  return error instanceof Error ? error.message : "Something went wrong.";
}

export function RecoverView({
  state,
  error = null,
  onSubmit,
  onRetry,
}: {
  state: RecoverState;
  error?: string | null;
  onSubmit: (password: string) => void;
  onRetry?: () => void;
}) {
  return (
    <AuthPanel title="Recover Password">
      {state.step === "loading" && <StatusNotice tone="loading">Reading the link...</StatusNotice>}
      {(state.step === "ready" || state.step === "busy") && (
        <>
          <p className="text-sm">
            {state.waiting.email
              ? `Choose a new password for ${masked(state.waiting.email)} on ${host(state.waiting.server)}.`
              : `Choose a new password for your account on ${host(state.waiting.server)}.`}{" "}
            Every device signed in to it is signed out.
          </p>
          <NewPassword
            busy={state.step === "busy"}
            error={error ? { message: error } : null}
            submit="Change password"
            passwordMinLength={state.waiting.passwordMinLength}
            onSubmit={onSubmit}
          />
        </>
      )}
      {state.step === "done" && (
        <>
          <p role="status" className="text-sm">
            Password changed. Sign in with it as {state.username}. {state.note}
          </p>
          <RecoveredDataNote contentNeedsKey={state.contentNeedsKey} />
          <Link to={settingsPath("accounts")} className="primary-button inline-block">
            Go to settings
          </Link>
        </>
      )}
      {state.step === "failed" && (
        <>
          <StatusNotice tone="error">{state.message}</StatusNotice>
          {state.retry && onRetry && (
            <button type="button" className="primary-button" onClick={onRetry}>
              Try Again
            </button>
          )}
          <Link to={settingsPath("accounts")} className="secondary-button inline-block">
            Go to settings
          </Link>
        </>
      )}
    </AuthPanel>
  );
}
