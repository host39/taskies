import { type AccountKind, createAccount, type NewAccount } from "@taskies/wasm";
import type { Collection } from "@taskies/wasm/caldav";
import { AddCalDavLists } from "@web/components/Accounts/AddCalDavLists";
import { describe } from "@web/components/Accounts/Field";
import { TaskiesSignIn } from "@web/components/Accounts/TaskiesSignIn";
import { message, useUi } from "@web/components/Shell/ui";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import { newId } from "@web/ids";
import { type Setup, setupStatus, wipe } from "@web/sync/auth";
import { CORS_HELP, calendarProjects, discover, startState } from "@web/sync/caldav";
import { connect as connectEtesync, ETESYNC_HELP } from "@web/sync/etesync";
import { useSync } from "@web/sync/hooks";
import { autoUnlock } from "@web/sync/signin";
import { SyncError } from "@web/sync/types";
import { connectWebdav, WEBDAV_HELP } from "@web/sync/webdav";
import { useWorkspaceState } from "@web/workspace/hooks";
import { type FormEvent, useId, useRef, useState } from "react";

type ServerKind = Exclude<AccountKind, "davx">;

type AddAccountProps = {
  kind: ServerKind;
  /** Called with the new account's name once it is connected, with nothing on Cancel. */
  onDone: (connected?: string) => void;
};

const TITLE: Record<ServerKind, string> = {
  taskies: "Taskies Server",
  caldav: "CalDAV",
  etesync: "EteSync",
  webdav: "WebDAV",
};

const ADDRESS: Record<ServerKind, string> = {
  taskies: "Server address",
  caldav: "CalDAV address",
  etesync: "Server address",
  webdav: "WebDAV Folder URL",
};

const PLACEHOLDER: Record<ServerKind, string> = {
  taskies: "https://tasks.example.com",
  caldav: "https://cloud.example.com/remote.php/dav",
  etesync: "https://etesync.example.com",
  webdav: "https://files.example.com/tasks",
};

const HELP: Record<ServerKind, string> = {
  taskies: CORS_HELP,
  caldav: CORS_HELP,
  etesync: ETESYNC_HELP,
  webdav: WEBDAV_HELP,
};

const SUBMIT: Record<ServerKind, string> = {
  taskies: "Next",
  caldav: "Find task lists",
  etesync: "Sign in",
  webdav: "Connect",
};

const BUSY: Record<ServerKind, string> = {
  taskies: "Checking server…",
  caldav: "Looking for task lists",
  etesync: "Signing in",
  webdav: "Checking Folder…",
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
 * user name and app password, then the task calendars to sync. EteSync: the server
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
  const addingCalendars = useRef(false);
  const [setup, setSetup] = useState<Setup | null>(null);
  const [availableCalendars, setAvailableCalendars] = useState<{
    calendars: Collection[];
    home: string;
  } | null>(null);

  const input = (): NewAccount => ({
    kind,
    name: name.trim() || host(url.trim()),
    url: url.trim(),
    username: kind === "taskies" ? undefined : username,
    order: 0,
  });

  const next = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError(null);
    let checked: ReturnType<typeof createAccount>;
    try {
      // The domain checks the URL (https) and user name before anything leaves the device.
      checked = createAccount(input(), "check", 0);
      setUrl(checked.url);
    } catch (caught) {
      setError({ message: message(caught) });
      return;
    }
    setBusy(true);
    try {
      if (kind === "taskies") {
        setSetup(await setupStatus(checked.url));
      } else if (kind === "caldav") {
        setAvailableCalendars(await discover(url.trim(), username.trim(), password));
      } else {
        if (!sync) return;
        if (kind === "webdav") {
          const state = await connectWebdav(checked.url, checked.username, password);
          await sync.addAccount({ ...input(), url: checked.url }, password, state);
        } else {
          await connectDirect();
        }
        onDone(input().name);
      }
    } catch (caught) {
      setError({
        message: kind === "taskies" ? describe(caught) : message(caught),
        help: caught instanceof SyncError ? caught.help : undefined,
      });
    } finally {
      setBusy(false);
    }
  };

  /** EteSync signs in and keeps the session, not the password. */
  const connectDirect = async () => {
    const secret = await connectEtesync(url.trim(), username.trim(), password);
    await sync?.addAccount(input(), JSON.stringify(secret));
  };

  const addCaldav = async (chosenCalendars: Collection[]) => {
    if (!sync || addingCalendars.current || !availableCalendars || !chosenCalendars.length) return;
    addingCalendars.current = true;
    setBusy(true);
    try {
      const chosen = calendarProjects(chosenCalendars, projects, Date.now(), newId);
      const state = startState(
        chosen.map(({ calendar, project }) => ({ calendar, projectId: project.id })),
        availableCalendars.home
      );
      const saved = await run(() =>
        sync.addAccount(input(), password, state, {
          projects: { put: chosen.map(({ project }) => project) },
        })
      );
      if (saved) onDone(input().name);
    } finally {
      addingCalendars.current = false;
      setBusy(false);
    }
  };

  const blocked = kind === "taskies" ? undefined : sync?.plainBlocked(kind);
  if (blocked) {
    return (
      <div className="space-y-3 text-sm" role="alert">
        <p>{blocked}</p>
        <div className="pref-actions">
          <button
            type="button"
            className="secondary-button"
            onClick={() => onDone()}
            data-autofocus
          >
            Close
          </button>
        </div>
      </div>
    );
  }

  if (setup) {
    return (
      <div>
        <TaskiesSignIn
          url={url}
          initial={setup}
          intent={{ kind: "add", name: name.trim() }}
          onCancel={() => onDone()}
          onToken={async (token, keys, signIn) => {
            try {
              const account = await sync?.connectTaskies(input(), token, signIn);
              if (sync && account && keys) await autoUnlock(sync, account.id, keys);
            } finally {
              if (keys) wipe(keys);
            }
            onDone(input().name);
          }}
        />
      </div>
    );
  }

  if (availableCalendars) {
    return (
      <AddCalDavLists
        calendars={availableCalendars.calendars}
        busy={busy}
        error={error?.message}
        onChoose={addCaldav}
        onCancel={() => onDone()}
      />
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
          readOnly={busy}
          required
          className="text-field"
          placeholder={PLACEHOLDER[kind]}
          value={url}
          onChange={(event) => setUrl(event.target.value)}
        />
      </div>
      <div>
        <label htmlFor={`${id}-name`} className="field-label">
          Name in the Sidebar
        </label>
        <input
          id={`${id}-name`}
          className="text-field"
          placeholder={url ? host(url) : "Work"}
          value={name}
          maxLength={120}
          readOnly={busy}
          onChange={(event) => setName(event.target.value)}
        />
      </div>
      {kind !== "taskies" && (
        <>
          <div>
            <label htmlFor={`${id}-user`} className="field-label">
              User Name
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
              {kind === "caldav" ? "App Password" : "Password"}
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
        <StatusNotice tone="error">
          {error.message}{" "}
          {error.help && (
            <a href={error.help} target="_blank" rel="noreferrer" className="underline">
              How to Allow This Site
            </a>
          )}
        </StatusNotice>
      )}
      {kind !== "taskies" && !error && (
        <p className="text-sm text-muted">
          <a href={HELP[kind]} target="_blank" rel="noreferrer" className="underline">
            {`Learn More About ${TITLE[kind]}`}
          </a>
        </p>
      )}
      {busy && kind === "taskies" && (
        <StatusNotice tone="loading" title="Checking Sign-In Options…">
          Connecting to your Taskies server.
        </StatusNotice>
      )}
      <div className="pref-actions">
        <button type="button" className="secondary-button" onClick={() => onDone()}>
          Cancel
        </button>
        <button type="submit" className="primary-button" disabled={busy}>
          {(busy ? BUSY : SUBMIT)[kind]}
        </button>
      </div>
    </form>
  );
}
