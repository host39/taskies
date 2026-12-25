import { ReconnectNotice } from "@web/components/Accounts/ReconnectNotice";
import { SignupRequest } from "@web/components/Accounts/SignupRequest";
import { CenteredPage } from "@web/components/Layout/CenteredPage";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { Logo } from "@web/components/Logo/Logo";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import { settingsPath } from "@web/routes/path";
import { OriginalAccountRequired } from "@web/sync/account-identity";
import { useSync } from "@web/sync/hooks";
import { finishOidc, flowStore } from "@web/sync/oidc";
import { complete, returnSection } from "@web/sync/signin";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";

export type Progress =
  | { step: "working" }
  | { step: "pending"; server: string; token: string }
  | { step: "failed"; message: string; separate?: boolean };

/**
 * The redirect URI of OpenID Connect sign-in (`/auth/callback`): checks the provider's answer
 * against the flow this tab started, trades it for a Taskies session, and goes to the settings.
 * The apps come here too, with the answer the system browser handed back (`@web/sync/return`).
 */
export default function CallbackPage() {
  const sync = useSync();
  const navigate = useNavigate();
  const started = useRef(false);
  const [progress, setProgress] = useState<Progress>({ step: "working" });

  useEffect(() => {
    // Runs once, also under StrictMode: the code works once and the flow is removed on use.
    if (started.current) return;
    started.current = true;
    const current = new URL(window.location.href);
    // The code and state leave the address bar and the history at once.
    window.history.replaceState(null, "", window.location.pathname);
    const storage = flowStore();
    if (!sync || !storage) {
      setProgress({ step: "failed", message: "Sign-in needs this browser's storage." });
      return;
    }
    finishOidc(current, { storage })
      .then(async (result) => {
        const outcome = await complete(sync, { ...result, method: "oidc" });
        if (outcome.pending) {
          setProgress({ step: "pending", server: outcome.server, token: outcome.token });
        } else navigate(settingsPath(returnSection(result.intent)), { replace: true });
      })
      .catch((error: unknown) => {
        setProgress({
          step: "failed",
          message: error instanceof Error ? error.message : "Sign-in failed. Start again.",
          separate: error instanceof OriginalAccountRequired,
        });
      });
  }, [sync, navigate]);

  return <CallbackView progress={progress} />;
}

export function CallbackView({ progress }: { progress: Progress }) {
  return (
    <AuthPanel title="Signing In">
      {progress.step === "working" && (
        <StatusNotice tone="loading">Finishing sign-in...</StatusNotice>
      )}
      {progress.step === "pending" && (
        <SignupRequest
          server={progress.server}
          token={progress.token}
          method="oidc"
          action={<SettingsLink />}
        />
      )}
      {progress.step === "failed" &&
        (progress.separate ? (
          <ReconnectNotice message={progress.message} />
        ) : (
          <StatusNotice tone="error">{progress.message}</StatusNotice>
        ))}
      {progress.step === "failed" && <SettingsLink />}
    </AuthPanel>
  );
}

function SettingsLink() {
  return (
    <Link to={settingsPath("accounts")} className="primary-button inline-block">
      Go to settings
    </Link>
  );
}

/**
 * The frame of the sign-in pages: no sidebar, and no `Referer` header for anything the page
 * loads or links to, since the address may have held a code or token.
 */
export function AuthPanel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <CenteredPage>
      <PageTitle page={title} />
      <meta name="referrer" content="no-referrer" />
      <div className="settings-card space-y-4 text-left">
        <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight">
          <Logo size={28} />
          Taskies
        </h1>
        {children}
      </div>
    </CenteredPage>
  );
}
