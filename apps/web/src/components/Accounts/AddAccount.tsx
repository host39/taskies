import { type AccountKind, createAccount, type NewAccount } from "@taskies/wasm";
import type { Collection } from "@taskies/wasm/caldav";
import { TaskiesSignIn } from "@web/components/Accounts/TaskiesSignIn";
import { message, useUi } from "@web/components/Shell/ui";
import { wipe } from "@web/sync/auth";
import { CORS_HELP, calendarProjects, discover, startState } from "@web/sync/caldav";
import { useSync } from "@web/sync/hooks";
import { autoUnlock } from "@web/sync/signin";
import { SyncError } from "@web/sync/types";
import { useWorkspaceState } from "@web/workspace/hooks";
import { type FormEvent, useId, useState } from "react";

type AddAccountProps = { kind: AccountKind; onDone: () => void };

/** The host of a URL, as a default account name. */
function host(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * Adds an account. Taskies: the server URL, then sign in or create an account. CalDAV: the URL,
 * user name and app password, then the task calendars to sync.
 */
export function AddAccount({ kind, onDone }: AddAccountProps) {
  const sync = useSync();
  const { projects } = useWorkspaceState();
  const { run } = useUi();
  const id = useId();
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<{ message: string; help?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState<"server" | "signIn" | "calendars">("server");
  const [calendars, setCalendars] = useState<Collection[]>([]);
  const [home, setHome] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());

  const input = (): NewAccount => ({
    kind,
    name: name.trim() || host(url.trim()),
    url: url.trim(),
    username: kind === "caldav" ? username : undefined,
    order: 0,
  });

  const next = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    try {
      // The domain checks the URL (https) and user name before anything leaves the device.
      const checked = createAccount(input(), "check", 0);
      setUrl(checked.url);
    } catch (caught) {
      setError({ message: message(caught) });
      return;
    }
    if (kind === "taskies") {
      setStep("signIn");
      return;
    }
    setBusy(true);
    try {
      const { home, calendars: found } = await discover(url.trim(), username.trim(), password);
      setHome(home);
      setCalendars(found);
      setPicked(new Set(found.filter((calendar) => !calendar.readOnly).map((c) => c.href)));
      setStep("calendars");
    } catch (caught) {
      setError({
        message: message(caught),
        help: caught instanceof SyncError ? caught.help : undefined,
      });
    } finally {
      setBusy(false);
    }
  };

  const addCaldav = async (event: FormEvent) => {
    event.preventDefault();
    if (!sync) return;
    const chosen = calendarProjects(
      calendars.filter((calendar) => picked.has(calendar.href)),
      projects,
      Date.now(),
      () => crypto.randomUUID()
    );
    const state = startState(
      chosen.map(({ calendar, project }) => ({ calendar, projectId: project.id })),
      home
    );
    const saved = await run(() =>
      sync.addAccount(input(), password, state, {
        projects: { put: chosen.map(({ project }) => project) },
      })
    );
    if (saved) onDone();
  };

  const blocked = kind === "caldav" ? sync?.caldavBlocked() : undefined;
  if (blocked) {
    return (
      <div className="space-y-3 text-sm" role="alert">
        <p>{blocked}</p>
        <div className="pref-actions">
          <button type="button" className="secondary-button" onClick={onDone} data-autofocus>
            Close
          </button>
        </div>
      </div>
    );
  }

  if (step === "signIn") {
    return (
      <div>
        <TaskiesSignIn
          url={url}
          intent={{ kind: "add", name: name.trim() }}
          onCancel={onDone}
          onToken={async (token, keys) => {
            try {
              const account = await sync?.addAccount(input(), token);
              if (sync && account && keys) await autoUnlock(sync, account.id, keys);
            } finally {
              if (keys) wipe(keys);
            }
            onDone();
          }}
        />
      </div>
    );
  }

  if (step === "calendars") {
    return (
      <form onSubmit={addCaldav} className="space-y-3">
        <fieldset>
          <legend className="text-base font-semibold">Task lists to sync</legend>
          <p className="mt-1 text-sm text-muted">
            Each list becomes a project in this account. Projects you add to the account later get a
            new list on the server.
          </p>
          {!calendars.length && (
            <p className="mt-2 text-sm text-faint">No task lists were found for this user.</p>
          )}
          <ul className="mt-2">
            {calendars.map((calendar) => (
              <li key={calendar.href}>
                <label className="flex min-h-12 cursor-pointer items-center gap-3 text-base">
                  <span className="min-w-0 flex-1">
                    {calendar.name}
                    {calendar.readOnly && <span className="text-sm text-faint"> (read only)</span>}
                  </span>
                  <input
                    type="checkbox"
                    role="switch"
                    className="pref-switch"
                    checked={picked.has(calendar.href)}
                    aria-checked={picked.has(calendar.href)}
                    onChange={(event) => {
                      const next = new Set(picked);
                      if (event.target.checked) next.add(calendar.href);
                      else next.delete(calendar.href);
                      setPicked(next);
                    }}
                  />
                </label>
              </li>
            ))}
          </ul>
        </fieldset>
        {error && (
          <p role="alert" className="text-sm text-overdue">
            {error.message}
          </p>
        )}
        <div className="pref-actions">
          <button type="button" className="secondary-button" onClick={onDone}>
            Cancel
          </button>
          <button type="submit" className="primary-button">
            Add account
          </button>
        </div>
      </form>
    );
  }

  return (
    <form onSubmit={next} className="space-y-3" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`} className="text-base font-semibold">
        {kind === "taskies" ? "Add a Taskies server" : "Add a CalDAV account"}
      </h3>
      <div>
        <label htmlFor={`${id}-url`} className="field-label">
          {kind === "taskies" ? "Server address" : "CalDAV address"}
        </label>
        <input
          id={`${id}-url`}
          // biome-ignore lint/a11y/noAutofocus: the form appears because the user asked to add an account
          autoFocus
          type="url"
          required
          className="text-field"
          placeholder={
            kind === "taskies"
              ? "https://tasks.example.com"
              : "https://cloud.example.com/remote.php/dav"
          }
          value={url}
          onChange={(event) => setUrl(event.target.value)}
        />
      </div>
      <div>
        <label htmlFor={`${id}-name`} className="field-label">
          Name in the sidebar
        </label>
        <input
          id={`${id}-name`}
          className="text-field"
          placeholder={url ? host(url) : "Work"}
          value={name}
          maxLength={120}
          onChange={(event) => setName(event.target.value)}
        />
      </div>
      {kind === "caldav" && (
        <>
          <div>
            <label htmlFor={`${id}-user`} className="field-label">
              User name
            </label>
            <input
              id={`${id}-user`}
              required
              autoComplete="username"
              className="text-field"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
            />
          </div>
          <div>
            <label htmlFor={`${id}-password`} className="field-label">
              App password
            </label>
            <input
              id={`${id}-password`}
              type="password"
              required
              autoComplete="current-password"
              className="text-field"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </div>
        </>
      )}
      {error && (
        <p role="alert" className="text-sm text-overdue">
          {error.message}{" "}
          {error.help && (
            <a href={error.help} target="_blank" rel="noreferrer" className="underline">
              How to allow this site
            </a>
          )}
        </p>
      )}
      {kind === "caldav" && !error && (
        <p className="text-sm text-muted">
          The browser reaches your server directly, so it must allow this site (CORS).{" "}
          <a href={CORS_HELP} target="_blank" rel="noreferrer" className="underline">
            Setup help
          </a>
        </p>
      )}
      <div className="pref-actions">
        <button type="button" className="secondary-button" onClick={onDone}>
          Cancel
        </button>
        <button type="submit" className="primary-button" disabled={busy}>
          {kind === "taskies" ? "Next" : busy ? "Looking for task lists" : "Find task lists"}
        </button>
      </div>
    </form>
  );
}
