import { StatusNotice } from "@web/components/Status/StatusNotice";
import { AuthPanel } from "@web/routes/auth/callback";
import { baseUrl, mailCaptcha } from "@web/sync/auth";
import { type FormEvent, useState } from "react";

export default function CopilotCaptchaPage() {
  const [server, setServer] = useState(window.location.origin);
  const [busy, setBusy] = useState(false);
  const [proof, setProof] = useState("");
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");

  async function verify(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setProof("");
    setCopied(false);
    setError("");
    try {
      const address = new URL(server.trim());
      if (address.search || address.hash) {
        throw new Error("Enter the Taskies server address without a query or link fragment.");
      }
      const result = await mailCaptcha(baseUrl(address.href), true);
      if (!result) throw new Error("Verification could not finish. Try again.");
      setProof(result);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Verification could not finish.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthPanel title="Verify for Copilot">
      <h2 className="text-base font-semibold">Verify for Copilot</h2>
      <p className="text-sm text-muted">
        Confirm the Taskies server address shown in your Copilot plugin settings.
      </p>
      <form className="space-y-3" onSubmit={(event) => void verify(event)}>
        <label className="form-field">
          <span>Taskies Server Address</span>
          <input
            type="url"
            className="field-control"
            value={server}
            required
            disabled={busy}
            onChange={(event) => {
              setServer(event.target.value);
              setProof("");
              setCopied(false);
              setError("");
            }}
          />
        </label>
        {busy && <StatusNotice tone="loading">Completing Verification…</StatusNotice>}
        {error && <StatusNotice tone="error">{error}</StatusNotice>}
        <button type="submit" className="primary-button" disabled={busy}>
          {proof ? "Verify Again" : "Verify"}
        </button>
      </form>
      {proof && (
        <div className="space-y-3">
          <p role="status" className="text-sm">
            Paste the response into <strong>CAPTCHA Response</strong> in your Copilot plugin
            settings. Enter <strong>SEND</strong> in <strong>Email Code</strong>, save and run a
            Taskies tool. The response is short-lived and can be used once.
          </p>
          <label className="form-field">
            <span>CAPTCHA Response</span>
            <textarea
              className="field-control w-full resize-none font-mono"
              rows={3}
              value={proof}
              readOnly
            />
          </label>
          {navigator.clipboard && (
            <button
              type="button"
              className="secondary-button"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(proof);
                  setCopied(true);
                } catch {
                  setError("Select the response to copy it.");
                }
              }}
            >
              {copied ? "Copied" : "Copy Response"}
            </button>
          )}
        </div>
      )}
    </AuthPanel>
  );
}
