import type { Account } from "@taskies/wasm";
import type { Collection } from "@taskies/wasm/caldav";
import { Dialog } from "@web/components/Dialog/Dialog";
import { message, useUi } from "@web/components/Shell/ui";
import { type Calendar, discover, readState, unsynced } from "@web/sync/caldav";
import { useSync } from "@web/sync/hooks";
import { SyncError } from "@web/sync/types";
import { useWorkspaceState } from "@web/workspace/hooks";
import { type FormEvent, useId, useState } from "react";
import { LuPlus } from "react-icons/lu";

/**
 * The task lists of a CalDAV account (`docs/sync.md`, "CalDAV"): the ones it syncs, each with
 * its project, "Stop syncing" (the project stays on this device), and "Add task lists" for
 * lists on the server it does not sync yet.
 */
export function Calendars({ account }: { account: Account }) {
  const sync = useSync();
  const { projects } = useWorkspaceState();
  const { run } = useUi();
  const id = useId();
  const [found, setFound] = useState<Collection[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; help?: string } | null>(null);
  const [stopping, setStopping] = useState<{ calendar: Calendar; name: string } | null>(null);
  const calendars = readState(account.state).calendars;

  const find = async () => {
    const secret = sync?.secret(account.id);
    if (!secret) {
      setError({ message: "Enter the app password first." });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const all = await discover(account.url, account.username, secret);
      const fresh = unsynced(all.calendars, account.state);
      setFound(fresh);
      setPicked(new Set(fresh.filter((calendar) => !calendar.readOnly).map((c) => c.href)));
    } catch (caught) {
      setError({
        message: message(caught),
        help: caught instanceof SyncError ? caught.help : undefined,
      });
    } finally {
      setBusy(false);
    }
  };

  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (!sync || !found) return;
    const chosen = found.filter((calendar) => picked.has(calendar.href));
    const saved = await run(() => sync.addCalendars(account.id, chosen));
    if (saved) setFound(null);
  };

  return (
    <section className="mt-3" aria-labelledby={`${id}-lists`}>
      <h3 id={`${id}-lists`} className="text-sm font-semibold">
        Task lists
      </h3>
      {calendars.length ? (
        <ul className="mt-1 space-y-1">
          {calendars.map((calendar) => {
            const project = projects.find((row) => row.id === calendar.projectId);
            const name = project?.name ?? calendar.name;
            return (
              <li key={calendar.projectId} className="flex items-center gap-2 text-sm">
                <span className="min-w-0 flex-1 truncate">{name}</span>
                {project && !project.parentId && (
                  <button
                    type="button"
                    className="header-button"
                    aria-label={`Stop syncing ${name}`}
                    onClick={() => setStopping({ calendar, name })}
                  >
                    Stop syncing
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="mt-1 text-sm text-faint">
          No task lists yet. Projects added to this account get a new list on the server.
        </p>
      )}
      {found ? (
        <form onSubmit={add} className="mt-2 space-y-2">
          <fieldset>
            <legend className="text-sm">Task lists on the server not synced yet</legend>
            {found.length ? (
              <ul className="mt-1 space-y-1">
                {found.map((calendar) => (
                  <li key={calendar.href}>
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={picked.has(calendar.href)}
                        onChange={(event) => {
                          const next = new Set(picked);
                          if (event.target.checked) next.add(calendar.href);
                          else next.delete(calendar.href);
                          setPicked(next);
                        }}
                      />
                      {calendar.name}
                      {calendar.readOnly && <span className="text-xs text-faint">(read only)</span>}
                    </label>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-1 text-sm text-faint">Every task list is synced already.</p>
            )}
          </fieldset>
          <div className="flex justify-end gap-2">
            <button type="button" className="secondary-button" onClick={() => setFound(null)}>
              Cancel
            </button>
            <button type="submit" className="primary-button" disabled={!picked.size}>
              Add task lists
            </button>
          </div>
        </form>
      ) : (
        <button
          type="button"
          className="header-button mt-2"
          disabled={busy}
          onClick={() => void find()}
        >
          <LuPlus aria-hidden size={13} />
          {busy ? "Looking for task lists" : "Add task lists"}
        </button>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-overdue">
          {error.message}{" "}
          {error.help && (
            <a href={error.help} target="_blank" rel="noreferrer" className="underline">
              Setup help
            </a>
          )}
        </p>
      )}
      <Dialog
        open={stopping !== null}
        onClose={() => setStopping(null)}
        label={`Stop syncing ${stopping?.name ?? ""}`}
        className="md:w-[min(28rem,calc(100vw-2rem))]"
      >
        <div className="space-y-3 p-5">
          <h2 className="text-base font-bold">Stop syncing {stopping?.name}?</h2>
          <p className="text-sm text-muted">
            The project and its sub-projects stay on this device as local projects, with their
            tasks. The task list and its tasks stay on the server as they are.
          </p>
          <div className="flex flex-wrap justify-end gap-2 pt-2">
            <button
              type="button"
              className="secondary-button"
              onClick={() => setStopping(null)}
              data-autofocus
            >
              Cancel
            </button>
            <button
              type="button"
              className="primary-button"
              onClick={() => {
                const projectId = stopping?.calendar.projectId;
                setStopping(null);
                if (sync && projectId) run(() => sync.removeCalendar(account.id, projectId));
              }}
            >
              Stop syncing
            </button>
          </div>
        </div>
      </Dialog>
    </section>
  );
}
