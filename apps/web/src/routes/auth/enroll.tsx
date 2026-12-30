import { describe } from "@web/components/Accounts/Field";
import { NewPassword, RecoveredDataNote } from "@web/components/Accounts/PasswordRecovery";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import { AuthPanel } from "@web/routes/auth/callback";
import { settingsPath } from "@web/routes/path";
import { readEnrollment } from "@web/sync/admin";
import { AuthError, enroll } from "@web/sync/auth";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

/** Password setup for an invitation or an administrator's reset. Reads the fragment locally
 * and sends nothing until the recipient explicitly submits a password for the displayed server. */
export default function EnrollPage() {
  const [link, setLink] = useState(() => readEnrollment(window.location.hash));
  const [result, setResult] = useState<{ username: string; contentNeedsKey: boolean }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; field?: string } | null>(null);
  useEffect(() => {
    window.history.replaceState(window.history.state, "", window.location.pathname);
  }, []);

  const setPassword = async (password: string) => {
    if (!link || busy) return;
    setBusy(true);
    setError(null);
    try {
      setResult(await enroll(link.server, link.token, password));
      setLink(null);
    } catch (caught) {
      setError({
        field: caught instanceof AuthError ? caught.field : undefined,
        message:
          caught instanceof AuthError &&
          caught.code === "VALIDATION_ERROR" &&
          caught.field === "enrollment"
            ? "This link is used, expired, or unknown. Ask your administrator for a new one."
            : describe(caught),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthPanel title="Set Up Your Password">
      {link ? (
        <>
          <p className="text-sm break-all">
            Set a password for your account on {link.server}. Continue only if this is the server
            you expected.
          </p>
          <NewPassword submit="Set Password" busy={busy} error={error} onSubmit={setPassword} />
        </>
      ) : result ? (
        <>
          <p role="status">Password set. You can now sign in as {result.username}.</p>
          {result.contentNeedsKey && <RecoveredDataNote contentNeedsKey />}
          <Link className="primary-button" to={settingsPath("accounts")}>
            Go to Accounts and Sync
          </Link>
        </>
      ) : (
        <StatusNotice tone="error" title="Password Setup Link Unavailable">
          Ask your administrator for a complete password setup link.
        </StatusNotice>
      )}
    </AuthPanel>
  );
}
