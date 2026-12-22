import { describe, Failure, Field } from "@web/components/Accounts/Field";
import { AuthError, requestSignup } from "@web/sync/auth";
import { PENDING_NOTICE } from "@web/sync/signin";
import type { Fetch } from "@web/sync/types";
import { type FormEvent, type ReactNode, useId, useState } from "react";

/** The longest note the server takes. */
export const NOTE_MAX = 1000;

/**
 * Sends the request for approval. A server that does not take requests (`404`) is not an error:
 * the account just waits for an administrator who looks at the user list.
 */
export async function ask(
  server: string,
  token: string,
  input: { email?: string; note?: string },
  fetcher?: Fetch
): Promise<void> {
  try {
    await requestSignup(server, token, input, fetcher);
  } catch (caught) {
    if (caught instanceof AuthError && caught.status === 404) return;
    throw caught;
  }
}

type SignupRequestProps = {
  server: string;
  /** The pending account's session token. */
  token: string;
  /** How the account signed in; an email sign-in has a verified address already. */
  method: "password" | "oidc" | "email" | "passkey" | "forward";
  /** What the person does next (continue, go to settings), shown with the notice. */
  action: ReactNode;
  /** Starts on the notice (tests). */
  done?: boolean;
};

/**
 * Shown right after a sign-in that returned an account waiting for approval: an optional address
 * to hear the answer at and a note for the administrators, or skip. Then the notice.
 */
export function SignupRequest({ server, token, method, action, done = false }: SignupRequestProps) {
  const id = useId();
  const [finished, setFinished] = useState(done);
  const [email, setEmail] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; field?: string } | null>(null);

  if (finished) {
    return (
      <div className="space-y-3" role="status">
        <p className="text-sm">{PENDING_NOTICE}</p>
        <div className="pref-actions">{action}</div>
      </div>
    );
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await ask(server, token, { email: method === "email" ? undefined : email, note });
      setFinished(true);
    } catch (caught) {
      setError({ message: describe(caught), field: (caught as AuthError).field });
    } finally {
      setBusy(false);
    }
  };

  const invalid = (field: string) => (error?.field === field ? true : undefined);

  return (
    <form onSubmit={submit} className="space-y-3" aria-label="Ask for Approval">
      <p className="text-sm">
        Your account waits for an administrator of this server to approve it. You can ask them now.
      </p>
      {method !== "email" && (
        <Field id={`${id}-email`} label="Email for the Answer">
          <input
            id={`${id}-email`}
            type="email"
            className="text-field"
            autoComplete="email"
            value={email}
            aria-invalid={invalid("email")}
            onChange={(event) => setEmail(event.target.value)}
          />
        </Field>
      )}
      <Field id={`${id}-note`} label="Who You Are and Why You Want an Account">
        <textarea
          id={`${id}-note`}
          className="text-field"
          rows={3}
          maxLength={NOTE_MAX}
          value={note}
          aria-invalid={invalid("note")}
          onChange={(event) => setNote(event.target.value)}
        />
      </Field>
      <Failure error={error} />
      <div className="pref-actions">
        <button type="button" className="secondary-button" onClick={() => setFinished(true)}>
          Skip
        </button>
        <button type="submit" className="primary-button" disabled={busy}>
          Ask for Approval
        </button>
      </div>
    </form>
  );
}
