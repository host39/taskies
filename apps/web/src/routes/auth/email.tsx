import { ReconnectNotice } from "@web/components/Accounts/ReconnectNotice";
import { SecondStep } from "@web/components/Accounts/SecondStep";
import { SignupRequest } from "@web/components/Accounts/SignupRequest";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import { AuthPanel } from "@web/routes/auth/callback";
import { settingsPath } from "@web/routes/path";
import { OriginalAccountRequired } from "@web/sync/account-identity";
import { emailVerify, isStep, type MfaStep, type SignIn } from "@web/sync/auth";
import { forget, mailLink, masked, sameMailServer, type Waiting, waiting } from "@web/sync/email";
import { useSync } from "@web/sync/hooks";
import { browserStore, complete, host, returnSection } from "@web/sync/signin";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";

export type LinkState =
  | { step: "loading" }
  | { step: "ready"; waiting: Waiting }
  | { step: "busy"; waiting: Waiting }
  | { step: "second"; waiting: Waiting; challenge: MfaStep }
  | { step: "pending"; server: string; token: string }
  | { step: "failed"; message: string; separate?: boolean };

/**
 * The page of the mailed sign-in link (`AUTH_EMAIL_LINK_URL`, `/auth/email?server=...#token=...`). Mail
 * scanners open links before people do, so it never signs in on load: it takes the token out of
 * the address bar and waits for "Continue signing in". The token goes only to the server this
 * browser asked for the mail.
 */
export default function EmailLinkPage() {
  const sync = useSync();
  const navigate = useNavigate();
  const link = useRef<ReturnType<typeof mailLink> | null>(null);
  const [state, setState] = useState<LinkState>({ step: "loading" });

  useEffect(() => {
    link.current ??= mailLink(window.location);
    window.history.replaceState(null, "", window.location.pathname);
    const storage = browserStore("local");
    setState(read(link.current.token, storage ? waiting(storage) : null, link.current.server));
  }, []);

  const proceed = async () => {
    if (state.step !== "ready" || !link.current?.token || !sync) return;
    const found = state.waiting;
    setState({ step: "busy", waiting: found });
    try {
      const outcome = await emailVerify(found.server, { token: link.current.token });
      link.current = null;
      const storage = browserStore("local");
      if (storage) forget(storage);
      if (isStep(outcome)) setState({ step: "second", waiting: found, challenge: outcome });
      else await finish(found, outcome);
    } catch (error) {
      fail(error);
    }
  };

  const fail = (error: unknown) =>
    setState({
      step: "failed",
      message: error instanceof Error ? error.message : "Sign-in failed. Request a new link.",
      separate: error instanceof OriginalAccountRequired,
    });

  const finish = async (found: Waiting, session: SignIn) => {
    if (!sync) return;
    const outcome = await complete(sync, {
      server: found.server,
      intent: found.intent,
      session,
      method: "email",
      username: found.email,
    });
    if (outcome.pending) {
      setState({ step: "pending", server: outcome.server, token: outcome.token });
    } else navigate(settingsPath(returnSection(found.intent)), { replace: true });
  };

  if (state.step === "second") {
    return (
      <AuthPanel title="Continue Signing In">
        <SecondStep
          url={state.waiting.server}
          step={state.challenge}
          onSession={(session) => finish(state.waiting, session).catch(fail)}
          onCancel={() =>
            navigate(settingsPath(returnSection(state.waiting.intent)), { replace: true })
          }
        />
      </AuthPanel>
    );
  }

  return <EmailLinkView state={state} onContinue={proceed} />;
}

/** What the page can do with the token and the sign-in this browser waits for. */
export function read(
  token: string | null,
  found: Waiting | null,
  sender: string | null
): LinkState {
  if (!token) return { step: "failed", message: "This sign-in link is incomplete." };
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
  if (found.setup) {
    return {
      step: "failed",
      message:
        "Setting up a server needs the code: type it in the tab where you entered the setup token.",
    };
  }
  return { step: "ready", waiting: found };
}

export function EmailLinkView({ state, onContinue }: { state: LinkState; onContinue: () => void }) {
  return (
    <AuthPanel title="Continue Signing In">
      {state.step === "loading" && <StatusNotice tone="loading">Reading the link...</StatusNotice>}
      {(state.step === "ready" || state.step === "busy") && (
        <>
          <p className="text-sm">
            Sign in to {host(state.waiting.server)} as {masked(state.waiting.email)}?
          </p>
          <button
            type="button"
            className="primary-button"
            disabled={state.step === "busy"}
            onClick={onContinue}
          >
            Continue signing in
          </button>
        </>
      )}
      {state.step === "pending" && (
        <SignupRequest
          server={state.server}
          token={state.token}
          method="email"
          action={
            <Link to={settingsPath("accounts")} className="primary-button inline-block">
              Go to settings
            </Link>
          }
        />
      )}
      {state.step === "failed" && (
        <>
          {state.separate ? (
            <ReconnectNotice message={state.message} />
          ) : (
            <StatusNotice tone="error">{state.message}</StatusNotice>
          )}
          <Link to={settingsPath("accounts")} className="secondary-button inline-block">
            Go to settings
          </Link>
        </>
      )}
    </AuthPanel>
  );
}
