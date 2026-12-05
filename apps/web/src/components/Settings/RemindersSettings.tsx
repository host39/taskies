import {
  PrefButton,
  PrefGroup,
  PrefItem,
  PrefSwitch,
  Prefs,
  PrefTime,
} from "@web/components/Settings/Pref";
import { useUi } from "@web/components/Shell/ui";
import { useReminders } from "@web/reminders/hooks";
import { autostart } from "@web/reminders/tray";
import { SETTINGS } from "@web/store/types";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useEffect, useState } from "react";
import { LuBellOff, LuBellRing, LuCalendarClock, LuClock, LuPower } from "react-icons/lu";

/** The time all-day tasks ring, notification permission, start on login, and the next ring. */
export function RemindersSettings() {
  const workspace = useWorkspace();
  const { settings } = useWorkspaceState();
  const { run } = useUi();
  const value = useReminders();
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
    <Prefs>
      <PrefGroup label="Reminders">
        <PrefTime
          icon={<LuClock aria-hidden size={24} />}
          title="Reminder time for all-day tasks"
          value={time}
          onChange={(next) => run(() => workspace.setReminderTime(`${next}:00`))}
        />
        {!desktop && permission === "default" && (
          <PrefButton
            icon={<LuBellRing aria-hidden size={24} />}
            tone="accent"
            title="Allow notifications"
            summary="Notifications are off until you allow them"
            onClick={allow}
          />
        )}
        {!desktop && permission === "denied" && (
          <PrefItem
            icon={<LuBellOff aria-hidden size={24} />}
            title="Notifications are blocked"
            summary={
              mobile
                ? "Allow them for Taskies in your phone's settings."
                : "Allow them for this site in your browser settings."
            }
          />
        )}
        {desktop && login !== null && (
          <PrefSwitch
            icon={<LuPower aria-hidden size={24} />}
            title="Start Taskies when you log in"
            checked={login}
            onChange={toggleLogin}
          />
        )}
        <PrefItem
          icon={<LuCalendarClock aria-hidden size={24} />}
          title="Next reminder"
          summary={next ? nextLabel(next) : "No reminders this week"}
        />
      </PrefGroup>
    </Prefs>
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
