import { useUi } from "@web/components/Shell/ui";
import { useReminders } from "@web/reminders/hooks";
import { autostart } from "@web/reminders/tray";
import { SETTINGS } from "@web/store/types";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useEffect, useId, useState } from "react";

/** The time all-day tasks ring, notification permission, start on login, and the next ring. */
export function RemindersSettings() {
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
