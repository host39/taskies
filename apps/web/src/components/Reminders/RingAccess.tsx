// The "reminders will not ring" note under a task's reminders, and the first-reminder ask (#109).

import type { ReminderMode } from "@taskies/wasm";
import { log } from "@web/logging";
import { ask, type Missing, missing } from "@web/reminders/access";
import { useReminders } from "@web/reminders/hooks";
import {
  type Access,
  alarmAccess,
  openAlarmSettings,
  openNotificationSettings,
} from "@web/reminders/mobile";
import { local } from "@web/reminders/reminders";
import { useCallback, useEffect, useState } from "react";
import { LuBellOff } from "react-icons/lu";

export type RingAccess = {
  missing: (mode?: ReminderMode) => Missing[];
  /** Asks for notifications (and Android alarms) when the app has not asked yet. */
  ask: () => void;
  /** Fixes one missing piece: the dialog or the matching system setting. */
  fix: (what: Missing) => void;
};

/**
 * Notification permission and Android alarm access, read again when the app comes back from
 * the system settings. The desktop app always notifies, so nothing is missing there.
 */
export function useRingAccess(): RingAccess {
  const value = useReminders();
  const notifier = value?.platform === "desktop" ? undefined : value?.notifier;
  const mobile = value?.platform === "mobile";
  const [permission, setPermission] = useState<NotificationPermission | null>(null);
  const [access, setAccess] = useState<Access | null>(null);

  const read = useCallback(async () => {
    if (!notifier) return;
    setPermission(await notifier.permission());
    if (mobile) setAccess(await alarmAccess());
  }, [notifier, mobile]);

  useEffect(() => {
    if (!notifier) return;
    const fail = (error: unknown) =>
      log("warn", "web.reminders.permission.failed", { error: String(error) });
    read().catch(fail);
    const visible = () => {
      if (document.visibilityState === "visible") read().catch(fail);
    };
    document.addEventListener("visibilitychange", visible);
    return () => document.removeEventListener("visibilitychange", visible);
  }, [notifier, read]);

  const settle = (action: Promise<unknown>) => {
    action
      .then(read)
      .catch((error: unknown) =>
        log("warn", "web.reminders.permission.failed", { error: String(error) })
      );
  };

  return {
    missing: (mode) => missing(permission, access, mode),
    ask: () => {
      if (!notifier || permission === "denied" || (permission === "granted" && !mobile)) return;
      settle(
        ask({
          notifier,
          access: mobile ? alarmAccess : async () => null,
          open: openAlarmSettings,
          memory: local(),
        })
      );
    },
    fix: (what) => {
      if (!notifier) return;
      if (what === "notifications") settle(notifier.request());
      else if (what === "blocked" && mobile) settle(openNotificationSettings());
      else if (what === "exact" || what === "fullScreen") settle(openAlarmSettings(what));
    },
  };
}

const TEXT: Record<Missing, { note: string; button?: string }> = {
  notifications: { note: "Notifications are off, so reminders will not ring.", button: "Allow" },
  blocked: { note: "Notifications are off, so reminders will not ring.", button: "Settings" },
  exact: {
    note: "Alarms and reminders is off, so reminders may ring late.",
    button: "Allow",
  },
  fullScreen: {
    note: "Alarms need the lock screen to ring until handled.",
    button: "Allow",
  },
};

/** One line per missing piece, each with the button that fixes it. */
export function RingNote({
  access,
  mode,
  browser,
}: {
  access: RingAccess;
  mode?: ReminderMode;
  /** In a browser, a block is undone in the site settings, which the app cannot open. */
  browser: boolean;
}) {
  const items = access.missing(mode);
  if (items.length === 0) return null;
  return (
    <div className="flex flex-col gap-2" role="status">
      {items.map((what) => {
        const text = TEXT[what];
        const settings = what === "blocked" && browser;
        return (
          <div key={what} className="flex items-center gap-2 text-sm text-muted">
            <LuBellOff aria-hidden size={16} className="shrink-0 text-accent-text" />
            <span className="flex-1">
              {settings ? "Notifications are blocked. Allow them in the site settings." : text.note}
            </span>
            {!settings && text.button && (
              <button
                type="button"
                className="chip text-accent-text"
                onClick={() => access.fix(what)}
              >
                {text.button}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
