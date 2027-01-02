import { Failure, Field } from "@web/components/Accounts/Field";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import { AuthPanel } from "@web/routes/auth/callback";
import { settingsPath } from "@web/routes/path";
import {
  AuthError,
  baseUrl,
  type Decision,
  decideSignup,
  type Review,
  reviewSignup,
} from "@web/sync/auth";
import { linkToken } from "@web/sync/email";
import { useSync, useSyncState } from "@web/sync/hooks";
import { host } from "@web/sync/signin";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";

/** The choice that names a server by its address, with no session. */
export const OTHER = "other";

/** A Taskies account this app can decide with. */
export type Choice = { id: string; name: string; url: string };

export type SignupState =
  | { step: "loading" }
  | { step: "choose"; error?: string }
  | { step: "working" }
  | { step: "review"; review: Review; server: string; session?: string; error?: string }
  | { step: "done"; decision: Decision }
  | { step: "failed"; message: string };

/**
 * The page of the approval link an administrator gets by mail (`AUTH_SIGNUP_LINK_URL`,
 * `/auth/signup#token=...`). It shows the request and decides nothing until the button is pressed
 * (mail scanners open links). The token does not name the server, so the person picks which of
 * their accounts, or an address, it goes to; the token stays in this page until it is used.
 */
export default function SignupPage() {
  const sync = useSync();
  const syncState = useSyncState();
  const token = useRef<string | null>(null);
  const [state, setState] = useState<SignupState>({ step: "loading" });

  useEffect(() => {
    if (token.current === null) token.current = linkToken(window.location.hash);
    window.history.replaceState(null, "", window.location.pathname);
    setState(token.current ? { step: "choose" } : { step: "failed", message: INCOMPLETE });
  }, []);

  const choices = useMemo(
    () =>
      sync
        ? syncState.accounts
            .filter((account) => account.kind === "taskies" && sync.hasSecret(account.id))
            .map((account) => ({ id: account.id, name: account.name, url: account.url }))
        : [],
    [sync, syncState]
  );

  const look = async (server: string, session: string | undefined) => {
    if (!token.current) return;
    setState({ step: "working" });
    try {
      const review = await reviewSignup(server, token.current, session);
      setState({ step: "review", review, server, session });
    } catch (caught) {
      setState({ step: "choose", error: failure(caught) });
    }
  };

  const decide = async () => {
    if (state.step !== "review" || !token.current) return;
    const { review, server, session } = state;
    setState({ step: "working" });
    try {
      const decision = await decideSignup(server, token.current, session);
      token.current = null;
      setState({ step: "done", decision });
    } catch (caught) {
      setState({ step: "review", review, server, session, error: failure(caught) });
    }
  };

  return (
    <SignupView
      state={state}
      choices={choices}
      onLook={(choice, address) => {
        const found = choices.find((item) => item.id === choice);
        if (found) void look(found.url, sync?.secret(found.id));
        else if (address.trim()) void look(baseUrl(address), undefined);
      }}
      onDecide={decide}
      onBack={() => setState({ step: "choose" })}
    />
  );
}

const INCOMPLETE = "This approval link is incomplete.";

/** What a failed call says; a sign-in problem is kept apart from a spent link. */
export function failure(error: unknown): string {
  if (error instanceof AuthError) {
    if (error.code === "INVALID_CODE") return "This link is used, expired, or unknown.";
    if (error.status === 401 || error.status === 403) {
      return "Sign in to this server as an administrator in Settings, then open the link again.";
    }
  }
  return error instanceof Error ? error.message : "Something went wrong.";
}

/** The server the page starts with: the only account, or none (the person picks). */
export function preselect(choices: Choice[]): string {
  return choices.length === 1 ? (choices[0]?.id ?? OTHER) : choices.length ? "" : OTHER;
}

const METHODS: Record<string, string> = {
  password: "Password",
  oidc: "OpenID Connect",
  email: "Email code",
};

/** How a sign-in method is named for the administrator. */
export function methodLabel(method: string): string {
  return METHODS[method] ?? method;
}

/** A time from the server as the reader's local date and time. */
export function when(iso: string): string {
  const time = new Date(iso);
  return Number.isNaN(time.getTime()) ? iso : time.toLocaleString();
}

export function SignupView({
  state,
  choices,
  onLook,
  onDecide,
  onBack,
}: {
  state: SignupState;
  choices: Choice[];
  onLook: (choice: string, address: string) => void;
  onDecide: () => void;
  onBack: () => void;
}) {
  return (
    <AuthPanel title="Account Request">
      {state.step === "loading" && <StatusNotice tone="loading">Reading the link...</StatusNotice>}
      {(state.step === "choose" || state.step === "working") && (
        <Pick
          choices={choices}
          busy={state.step === "working"}
          error={state.step === "choose" ? (state.error ?? null) : null}
          onLook={onLook}
        />
      )}
      {state.step === "review" && (
        <Details
          review={state.review}
          server={state.server}
          error={state.error ?? null}
          onDecide={onDecide}
          onBack={onBack}
        />
      )}
      {state.step === "done" && <Outcome decision={state.decision} />}
      {state.step === "failed" && <StatusNotice tone="error">{state.message}</StatusNotice>}
      {(state.step === "done" || state.step === "failed") && (
        <Link to={settingsPath("accounts")} className="secondary-button inline-block">
          Go to settings
        </Link>
      )}
    </AuthPanel>
  );
}

function Pick({
  choices,
  busy,
  error,
  onLook,
}: {
  choices: Choice[];
  busy: boolean;
  error: string | null;
  onLook: (choice: string, address: string) => void;
}) {
  const id = useId();
  const [selection, setSelection] = useState<string | null>(null);
  const [address, setAddress] = useState("");
  const choice = selection ?? preselect(choices);
  const available = choice === OTHER || choices.some((item) => item.id === choice);
  return (
    <form
      className="space-y-3"
      aria-label="Choose the server"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && available) onLook(choice, address);
      }}
    >
      <p className="text-sm">
        Someone asked for an account on a server you administer. Choose the server to see the
        request.
      </p>
      <Field id={`${id}-server`} label="Server">
        <select
          id={`${id}-server`}
          className="text-field"
          value={available ? choice : ""}
          onChange={(event) => setSelection(event.target.value)}
        >
          {!available && <option value="">Choose a Server</option>}
          {choices.map((item) => (
            <option key={item.id} value={item.id}>
              {`${item.name} (${host(item.url)})`}
            </option>
          ))}
          <option value={OTHER}>Another server</option>
        </select>
      </Field>
      {choice === OTHER && (
        <Field id={`${id}-address`} label="Server address">
          <input
            id={`${id}-address`}
            type="url"
            className="text-field"
            placeholder="https://tasks.example.com"
            required
            value={address}
            onChange={(event) => setAddress(event.target.value)}
          />
        </Field>
      )}
      <Failure error={error ? { message: error } : null} />
      <div className="pref-actions">
        <button type="submit" className="primary-button" disabled={busy || !available}>
          Show the request
        </button>
      </div>
    </form>
  );
}

function Details({
  review,
  server,
  error,
  onDecide,
  onBack,
}: {
  review: Review;
  server: string;
  error: string | null;
  onDecide: () => void;
  onBack: () => void;
}) {
  const reject = review.verdict === "reject";
  const rows: [string, string][] = [
    ["Display name", review.user.displayName],
    ["User name", review.user.username],
    ["Sign-in method", methodLabel(review.method)],
    [
      "Email",
      review.email
        ? `${review.email}${review.emailVerified ? "" : " (not verified)"}`
        : "None given",
    ],
    ["Note", review.note || "None"],
    ["Asked", when(review.requestedAt)],
    ["Link works until", when(review.expiresAt)],
  ];
  return (
    <div className="space-y-3">
      <p className="text-sm">{`Request for an account on ${host(server)}.`}</p>
      <dl className="space-y-2 text-sm">
        {rows.map(([name, value]) => (
          <div key={name}>
            <dt className="field-label">{name}</dt>
            <dd className="whitespace-pre-wrap break-words">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-muted">
        {reject
          ? "Rejecting deletes this account. The person can ask again with a new one."
          : "Approving lets this account sync on the server."}
      </p>
      <Failure error={error ? { message: error } : null} />
      <div className="pref-actions">
        <button type="button" className="secondary-button" onClick={onBack}>
          Choose another server
        </button>
        <button type="button" className="primary-button" onClick={onDecide}>
          {reject ? "Reject" : "Approve"}
        </button>
      </div>
    </div>
  );
}

function Outcome({ decision }: { decision: Decision }) {
  const name = `${decision.user.displayName} (${decision.user.username})`;
  return (
    <p role="status" className="text-sm">
      {decision.verdict === "reject"
        ? `Rejected. The account of ${name} is deleted.`
        : `Approved. ${name} can sync now.`}
    </p>
  );
}
