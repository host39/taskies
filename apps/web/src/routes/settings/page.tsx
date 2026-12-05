import { appDefaults } from "@taskies/wasm";
import { AccountsSettings } from "@web/components/Accounts/AccountsSettings";
import { AssistantSettings } from "@web/components/Assistant/AssistantSettings";
import { BackupSettings } from "@web/components/Backup/BackupSettings";
import { DefaultsForm } from "@web/components/Defaults/DefaultsForm";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { useUi } from "@web/components/Shell/ui";
import { ViewHeader } from "@web/components/View/ViewHeader";
import { clientConfig, type McpServer, mcpEnabled, startMcp, stopMcp } from "@web/mcp";
import { useReminders } from "@web/reminders/hooks";
import { autostart } from "@web/reminders/tray";
import { SETTINGS } from "@web/store/types";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useEffect, useId, useMemo, useState } from "react";
import { LuRotateCcw } from "react-icons/lu";

/**
 * App settings: sync accounts (#4), task defaults (#8), time tracking (#17), reminders (#7),
 * the AI helper (#14), then backup and restore (#11).
 */
export default function SettingsPage() {
  const workspace = useWorkspace();
  const { settings } = useWorkspaceState();
  const { run } = useUi();
  const base = useMemo(() => appDefaults(), []);
  const row = settings.find((item) => item.id === SETTINGS);
  const defaults = row?.defaults ?? {};
  const changed = Object.keys(defaults).length > 0;

  return (
    <div className="pb-16">
      <PageTitle page="Settings" />
      <ViewHeader title="Settings" />
      <AccountsSettings />
      <section aria-labelledby="task-defaults" className="mb-10">
        <div className="section-heading justify-between">
          <h2 id="task-defaults">Task defaults</h2>
          <button
            type="button"
            className="header-button"
            disabled={!changed}
            onClick={() => run(() => workspace.resetDefaults())}
          >
            <LuRotateCcw aria-hidden size={13} />
            Reset to app defaults
          </button>
        </div>
        <p className="mt-2 text-sm text-muted">
          New tasks start with these values. A project's own defaults, the view you add from, and
          what you type in quick add come first. Changing a default never changes existing tasks.
        </p>
        <DefaultsForm
          value={defaults}
          base={base}
          fallback="app default"
          pickProject
          onChange={(next) => run(() => workspace.setDefaults(next))}
        />
      </section>
      <section aria-labelledby="time-tracking" className="mb-10">
        <h2 id="time-tracking" className="section-heading">
          Time tracking
        </h2>
        <label className="mt-3 flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-1"
            checked={row?.parallelTimers ?? false}
            onChange={(event) => run(() => workspace.setParallelTimers(event.target.checked))}
            aria-describedby="parallel-timers-help"
          />
          <span>
            Allow parallel timers
            <span id="parallel-timers-help" className="block text-xs text-muted">
              Off: starting a timer stops the one that runs. On: several timers can run at once.
            </span>
          </span>
        </label>
      </section>
      <RemindersSettings />
      <AssistantSettings />
      <AiAppsSettings />
      <BackupSettings />
    </div>
  );
}

/** The time all-day tasks ring, notification permission, start on login, and the next ring. */
function RemindersSettings() {
  const workspace = useWorkspace();
  const { settings } = useWorkspaceState();
  const { run } = useUi();
  const value = useReminders();
  const id = useId();
  const [permission, setPermission] = useState<NotificationPermission | null>(null);
  const [login, setLogin] = useState<boolean | null>(null);
  const time = (settings.find((item) => item.id === SETTINGS)?.reminderTime ?? "09:00:00").slice(
    0,
    5
  );
  // The desktop app always notifies; browsers and phones ask first.
  const desktop = value?.platform === "desktop";
  const mobile = value?.platform === "mobile";
  const notifier = value?.notifier;

  useEffect(() => {
    if (!notifier || desktop) return;
    let live = true;
    notifier.permission().then((next) => live && setPermission(next));
    return () => {
      live = false;
    };
  }, [notifier, desktop]);

  useEffect(() => {
    if (!desktop) return;
    let live = true;
    autostart()
      .then((control) => control.enabled())
      .then((on) => live && setLogin(on))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [desktop]);

  const allow = async () => {
    if (notifier) setPermission(await notifier.request());
  };
  const toggleLogin = async (on: boolean) => {
    setLogin(on);
    try {
      await (await autostart()).set(on);
    } catch {
      setLogin(!on);
    }
  };

  const next = value?.reminders.next() ?? null;

  return (
    <section aria-labelledby="reminders" className="mb-10">
      <h2 id="reminders" className="section-heading">
        Reminders
      </h2>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <label htmlFor={`${id}-time`} className="text-sm">
          Reminder time for all-day tasks
        </label>
        <input
          id={`${id}-time`}
          type="time"
          className="chip"
          value={time}
          onChange={(event) => {
            if (event.target.value) {
              run(() => workspace.setReminderTime(`${event.target.value}:00`));
            }
          }}
        />
      </div>
      {!desktop && permission === "default" && (
        <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted">Notifications are off until you allow them.</span>
          <button type="button" className="chip" onClick={allow}>
            Allow notifications
          </button>
        </div>
      )}
      {!desktop && permission === "denied" && (
        <p className="mt-3 text-sm text-muted">
          {mobile
            ? "Notifications are blocked. Allow them for Taskies in your phone's settings."
            : "Notifications are blocked. Allow them for this site in your browser settings."}
        </p>
      )}
      {desktop && login !== null && (
        <label className="mt-3 flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={login}
            onChange={(event) => toggleLogin(event.target.checked)}
          />
          Start Taskies when you log in
        </label>
      )}
      <p className="mt-3 text-sm text-muted">
        {next ? `Next reminder: ${nextLabel(next)}` : "No reminders this week"}
      </p>
    </section>
  );
}

/** AI apps on this computer (desktop MCP, `docs/mcp.md`): on or off, and how to connect one. */
function AiAppsSettings() {
  const workspace = useWorkspace();
  const value = useReminders();
  const [server, setServer] = useState<McpServer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const desktop = value?.platform === "desktop";

  useEffect(() => {
    if (!desktop || !mcpEnabled()) return;
    let live = true;
    startMcp(workspace)
      .then((next) => live && setServer(next))
      .catch((reason: unknown) => live && setError(String(reason)));
    return () => {
      live = false;
    };
  }, [desktop, workspace]);

  if (!desktop) return null;

  const toggle = async (on: boolean) => {
    setError(null);
    try {
      if (on) setServer(await startMcp(workspace));
      else {
        await stopMcp();
        setServer(null);
      }
    } catch (reason) {
      setError(String(reason));
    }
  };

  return (
    <section aria-labelledby="ai-apps" className="mb-10">
      <h2 id="ai-apps" className="section-heading">
        AI apps
      </h2>
      <label className="mt-3 flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-1"
          checked={server !== null}
          onChange={(event) => toggle(event.target.checked)}
          aria-describedby="ai-apps-help"
        />
        <span>
          Let AI apps on this computer use Taskies (MCP)
          <span id="ai-apps-help" className="block text-xs text-muted">
            They can read, add and change tasks on this device, also local, CalDAV and encrypted
            ones. Every change can be undone. Only apps running under your account can connect.
          </span>
        </span>
      </label>
      {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
      {server && (
        <div className="mt-3 text-sm">
          <p className="text-muted">
            Add this to your AI app's MCP settings (for example Claude Desktop). Taskies must be
            running.
          </p>
          <pre className="mt-2 overflow-x-auto rounded-md bg-black/5 p-3 text-xs dark:bg-white/10">
            {clientConfig(server)}
          </pre>
        </div>
      )}
    </section>
  );
}

/** A local `YYYY-MM-DDTHH:MM:SS` as "Mon, Dec 7, 9:00 AM". */
function nextLabel(local: string): string {
  return new Date(local).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}
