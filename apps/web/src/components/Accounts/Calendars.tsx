import type { Account } from "@taskies/wasm";
import type { Collection } from "@taskies/wasm/caldav";
import { Dialog } from "@web/components/Dialog/Dialog";
import {
  PrefBlock,
  PrefButton,
  PrefGroup,
  PrefItem,
  PrefSwitch,
} from "@web/components/Settings/Pref";
import { message, useUi } from "@web/components/Shell/ui";
import { type Calendar, discover, readState, unsynced } from "@web/sync/caldav";
import { useSync } from "@web/sync/hooks";
import { SyncError } from "@web/sync/types";
import { useWorkspaceState } from "@web/workspace/hooks";
import { type FormEvent, useId, useState } from "react";
import { LuListChecks, LuListPlus, LuPlus, LuRefreshCw, LuRefreshCwOff } from "react-icons/lu";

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
    <PrefGroup title="Task Lists">
      {calendars.map((calendar) => {
        const project = projects.find((row) => row.id === calendar.projectId);
        const name = project?.name ?? calendar.name;
        return (
          <PrefItem
            key={calendar.projectId}
            icon={<LuRefreshCw aria-hidden size={24} />}
            title={<span className="block truncate">{name}</span>}
            summary="Syncing"
            end={
              project &&
              !project.parentId && (
                <button
                  type="button"
                  className="pref-icon-button -my-2 -mr-2"
                  aria-label={`Stop syncing ${name}`}
                  title="Stop Syncing"
                  onClick={() => setStopping({ calendar, name })}
                >
                  <LuRefreshCwOff aria-hidden size={20} />
                </button>
              )
            }
          />
        );
      })}
      {calendars.length === 0 && (
        <PrefItem
          icon={<LuListChecks aria-hidden size={24} />}
          title="No task lists yet"
          summary="Projects added to this account get a new list on the server."
        />
      )}
      {found ? (
        <form onSubmit={add} className="contents" aria-labelledby={`${id}-found`}>
          <PrefItem
            title={
              <span id={`${id}-found`} className="text-sm font-semibold text-muted">
                Task lists on the server not synced yet
              </span>
            }
          />
          {found.map((calendar) => (
            <PrefSwitch
              key={calendar.href}
              icon={<LuListPlus aria-hidden size={24} />}
              title={calendar.name}
              summary={calendar.readOnly ? "Read only" : undefined}
              checked={picked.has(calendar.href)}
              onChange={(on) => {
                const next = new Set(picked);
                if (on) next.add(calendar.href);
                else next.delete(calendar.href);
                setPicked(next);
              }}
            />
          ))}
          {found.length === 0 && (
            <PrefItem icon={<span />} title="Every task list is synced already." />
          )}
          <PrefBlock>
            <div className="pref-actions">
              <button type="button" className="secondary-button" onClick={() => setFound(null)}>
                Cancel
              </button>
              <button type="submit" className="primary-button" disabled={!picked.size}>
                Add Task Lists
              </button>
            </div>
          </PrefBlock>
        </form>
      ) : (
        <PrefButton
          icon={<LuPlus aria-hidden size={24} />}
          tone="accent"
          title={busy ? "Looking for task lists" : "Add Task Lists"}
          summary="Sync more lists from the server"
          disabled={busy}
          onClick={() => void find()}
        />
      )}
      {error && (
        <PrefItem
          tone="danger"
          title={<span role="alert">{error.message}</span>}
          summary={
            error.help && (
              <a href={error.help} target="_blank" rel="noreferrer" className="underline">
                Setup Help
              </a>
            )
          }
        />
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
          <div className="sheet-actions pt-2">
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
              Stop Syncing
            </button>
          </div>
        </div>
      </Dialog>
    </PrefGroup>
  );
}
