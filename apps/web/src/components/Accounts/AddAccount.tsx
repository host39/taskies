import { type AccountKind, createAccount, type NewAccount } from "@taskies/wasm";
import type { Collection } from "@taskies/wasm/caldav";
import { TaskiesSignIn } from "@web/components/Accounts/TaskiesSignIn";
import { message, useUi } from "@web/components/Shell/ui";
import { wipe } from "@web/sync/auth";
import { CORS_HELP, calendarProjects, discover, startState } from "@web/sync/caldav";
import { connect as connectEtesync, ETESYNC_HELP } from "@web/sync/etesync";
import { useSync } from "@web/sync/hooks";
import { autoUnlock } from "@web/sync/signin";
import { SyncError } from "@web/sync/types";
import { connect, WEBDAV_HELP } from "@web/sync/webdav";
import { useWorkspaceState } from "@web/workspace/hooks";
import { type FormEvent, useId, useState } from "react";

type AddAccountProps = { kind: AccountKind; onDone: () => void };

const TITLE: Record<AccountKind, string> = {
  taskies: "Add a Taskies server",
  caldav: "Add a CalDAV account",
  webdav: "Add a WebDAV folder",
  etesync: "Add an EteSync account",
};

const ADDRESS: Record<AccountKind, string> = {
  taskies: "Server address",
  caldav: "CalDAV address",
  webdav: "Folder address",
  etesync: "Server address",
};

const PLACEHOLDER: Record<AccountKind, string> = {
  taskies: "https://tasks.example.com",
  caldav: "https://cloud.example.com/remote.php/dav",
  webdav: "https://cloud.example.com/remote.php/dav/files/me/Taskies",
  etesync: "https://etesync.example.com",
};

/** What the server will hold, shown above the setup help. */
const NOTE: Record<AccountKind, string> = {
  taskies: "",
  caldav: "",
  webdav: "Taskies keeps one file per task and project in this folder, unencrypted. ",
  etesync:
    "Every task list of the account becomes a project, end-to-end encrypted. The password never leaves this device. ",
};

const HELP: Record<AccountKind, string> = {
  taskies: CORS_HELP,
  caldav: CORS_HELP,
  webdav: WEBDAV_HELP,
  etesync: ETESYNC_HELP,
};

const SUBMIT: Record<AccountKind, string> = {
  taskies: "Next",
  caldav: "Find task lists",
  webdav: "Connect folder",
  etesync: "Sign in",
};

const BUSY: Record<AccountKind, string> = {
  taskies: "Next",
  caldav: "Looking for task lists",
  webdav: "Connecting",
  etesync: "Signing in",
};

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
 * user name and app password, then the task calendars to sync. WebDAV: the folder URL, user name
 * and password; the folder is made (or found) before the account is added. EteSync: the server
 * URL, user name and password; the app signs in (the password is stretched in a worker) and
 * syncs every task list of the account.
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
    username: kind === "taskies" ? undefined : username,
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
      if (kind === "caldav") {
        const { home, calendars: found } = await discover(url.trim(), username.trim(), password);
        setHome(home);
        setCalendars(found);
        setPicked(new Set(found.filter((calendar) => !calendar.readOnly).map((c) => c.href)));
        setStep("calendars");
      } else {
        await connectDirect();
        onDone();
      }
    } catch (caught) {
      setError({
        message: message(caught),
        help: caught instanceof SyncError ? caught.help : undefined,
      });
    } finally {
      setBusy(false);
    }
  };

  /** WebDAV makes or finds the folder; EteSync signs in and keeps the session, not the password. */
  const connectDirect = async () => {
    if (kind === "webdav") {
      const state = await connect(url.trim(), username.trim(), password);
      await sync?.addAccount(input(), password, state);
      return;
    }
    const secret = await connectEtesync(url.trim(), username.trim(), password);
    await sync?.addAccount(input(), JSON.stringify(secret));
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

  const blocked = kind === "taskies" ? undefined : sync?.plainBlocked(kind);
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
        {TITLE[kind]}
      </h3>
      <div>
        <label htmlFor={`${id}-url`} className="field-label">
          {ADDRESS[kind]}
        </label>
        <input
          id={`${id}-url`}
          // biome-ignore lint/a11y/noAutofocus: the form appears because the user asked to add an account
          autoFocus
          type="url"
          required
          className="text-field"
          placeholder={PLACEHOLDER[kind]}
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
      {kind !== "taskies" && (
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
              {kind === "etesync" ? "Password" : "App password"}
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
      {kind !== "taskies" && !error && (
        <p className="text-sm text-muted">
          {NOTE[kind]}
          The browser reaches your server directly, so it must allow this site (CORS).{" "}
          <a href={HELP[kind]} target="_blank" rel="noreferrer" className="underline">
            Setup help
          </a>
        </p>
      )}
      <div className="pref-actions">
        <button type="button" className="secondary-button" onClick={onDone}>
          Cancel
        </button>
        <button type="submit" className="primary-button" disabled={busy}>
          {(busy ? BUSY : SUBMIT)[kind]}
        </button>
      </div>
    </form>
  );
}
