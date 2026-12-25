import { NewPassword, RESET_NOTE } from "@web/components/Accounts/PasswordRecovery";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import { AuthPanel } from "@web/routes/auth/callback";
import { settingsPath } from "@web/routes/path";
import { AuthError, endedNote } from "@web/sync/auth";
import { mailLink, masked, sameMailServer } from "@web/sync/email";
import { recover, type Waiting, waiting } from "@web/sync/recovery";
import { browserStore, host } from "@web/sync/signin";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";

export type RecoverState =
  | { step: "loading" }
  | { step: "ready"; waiting: Waiting }
  | { step: "busy"; waiting: Waiting }
  | { step: "done"; username: string; note: string }
  | { step: "failed"; message: string };

/**
 * The page of the mailed recovery link (`AUTH_PASSWORD_RECOVERY_URL`, `/auth/recover#token=...`).
 * Mail scanners open links before people do, so it never redeems the token on load: it takes the
 * token out of the address bar and waits for the new password. The token goes only to the server
 * this browser asked for the mail.
 */
export default function RecoverPage() {
  const link = useRef<ReturnType<typeof mailLink> | null>(null);
  const held = useRef<{ enrollment?: string }>({});
  const [state, setState] = useState<RecoverState>({ step: "loading" });
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    link.current ??= mailLink(window.location);
    window.history.replaceState(null, "", window.location.pathname);
    const storage = browserStore("local");
    setState(read(link.current.token, storage ? waiting(storage) : null, link.current.server));
  }, []);

  const submit = async (password: string) => {
    if (state.step !== "ready" || !link.current?.token) return;
    const found = state.waiting;
    setState({ step: "busy", waiting: found });
    setError(null);
    try {
      const set = await recover(found.server, link.current.token, password, held.current);
      link.current = null;
      setState({ step: "done", username: set.username, note: endedNote(set) });
    } catch (caught) {
      if (caught instanceof AuthError && caught.code === "INVALID_CODE") {
        setState({ step: "failed", message: failure(caught) });
        return;
      }
      setError(failure(caught));
      setState({ step: "ready", waiting: found });
    }
  };

  return <RecoverView state={state} error={error} onSubmit={submit} />;
}

/** What the page can do with the token and the recovery this browser waits for. */
export function read(
  token: string | null,
  found: Waiting | null,
  sender: string | null
): RecoverState {
  if (!token) return { step: "failed", message: "This recovery link is incomplete." };
  if (!found) {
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
}: {
  state: RecoverState;
  error?: string | null;
  onSubmit: (password: string) => void;
}) {
  return (
    <AuthPanel title="Recover Password">
      {state.step === "loading" && <StatusNotice tone="loading">Reading the link...</StatusNotice>}
      {(state.step === "ready" || state.step === "busy") && (
        <>
          <p className="text-sm">
            Choose a new password for {masked(state.waiting.email)} on {host(state.waiting.server)}.
            Every device signed in to it is signed out.
          </p>
          <NewPassword
            busy={state.step === "busy"}
            error={error ? { message: error } : null}
            submit="Change password"
            onSubmit={onSubmit}
          />
        </>
      )}
      {state.step === "done" && (
        <>
          <p role="status" className="text-sm">
            Password changed. Sign in with it as {state.username}. {state.note}
          </p>
          <p className="text-sm text-muted">{RESET_NOTE}</p>
          <Link to={settingsPath("accounts")} className="primary-button inline-block">
            Go to settings
          </Link>
        </>
      )}
      {state.step === "failed" && (
        <>
          <StatusNotice tone="error">{state.message}</StatusNotice>
          <Link to={settingsPath("accounts")} className="secondary-button inline-block">
            Go to settings
          </Link>
        </>
      )}
    </AuthPanel>
  );
}
