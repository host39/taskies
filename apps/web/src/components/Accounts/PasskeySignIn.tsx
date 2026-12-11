import { describe, Failure } from "@web/components/Accounts/Field";
import { AuthError, type SignIn } from "@web/sync/auth";
import { passkeySignIn } from "@web/sync/passkey";
import { autofillSupported } from "@web/sync/webauthn";
import { useEffect, useRef, useState } from "react";

type PasskeySignInProps = {
  url: string;
  /**
   * The username field is on show (marked `autocomplete="username webauthn"`): the browser may
   * offer passkeys in its autofill. Turning it off (another method picked) stops the wait.
   */
  autofill: boolean;
  /** Called with the session once a passkey signed in. */
  onSession: (session: SignIn) => Promise<void>;
};

/** Whether the ceremony ended because the person or the page stopped it. */
function cancelled(error: unknown): boolean {
  return error instanceof Error && error.name === "Cancelled";
}

/**
 * Passkey sign-in (rsauth ADR-015, `docs/sync.md`): "Sign in with a passkey" asks the browser for
 * any passkey of this server, and while the username field is on show the browser may offer them
 * in its autofill. Either ends in a session without a second step. Shown only where the server
 * offers passkeys and the browser has WebAuthn (not the desktop and phone apps).
 */
export function PasskeySignIn({ url, autofill, onSession }: PasskeySignInProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string } | null>(null);
  const [waitUntil, setWaitUntil] = useState(0);
  /** Bumped after the button's ceremony, which needs the autofill's wait to start again. */
  const [round, setRound] = useState(0);
  const waiting = useRef<AbortController | null>(null);
  const done = useRef(onSession);
  done.current = onSession;

  useEffect(() => {
    if (!waitUntil) return;
    const timer = setTimeout(() => setWaitUntil(0), Math.max(0, waitUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [waitUntil]);

  const fail = (caught: unknown) => {
    setError({ message: describe(caught) });
    if (caught instanceof AuthError && caught.wait) setWaitUntil(Date.now() + caught.wait * 1000);
  };

  // The autofill waits in the background; a failure shows once and the button tries again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `round` restarts the wait.
  useEffect(() => {
    if (!autofill || busy || waitUntil) return;
    const controller = new AbortController();
    waiting.current = controller;
    const run = async () => {
      if (!(await autofillSupported()) || controller.signal.aborted) return;
      try {
        const request = { mediation: "conditional" as const, signal: controller.signal };
        await done.current(await passkeySignIn(url, request));
      } catch (caught) {
        if (!controller.signal.aborted && !cancelled(caught)) fail(caught);
      }
    };
    void run();
    return () => controller.abort();
  }, [url, autofill, busy, waitUntil, round]);

  const start = async () => {
    // A browser runs one request at a time: the autofill's wait ends first.
    waiting.current?.abort();
    setBusy(true);
    setError(null);
    try {
      await onSession(await passkeySignIn(url));
    } catch (caught) {
      if (!cancelled(caught)) fail(caught);
    } finally {
      setBusy(false);
      setRound((value) => value + 1);
    }
  };

  return (
    <>
      <button
        type="button"
        className="secondary-button w-full"
        disabled={busy || waitUntil > 0}
        onClick={() => void start()}
      >
        {busy ? "Waiting for your passkey..." : "Sign in with a passkey"}
      </button>
      <Failure error={error} />
    </>
  );
}
