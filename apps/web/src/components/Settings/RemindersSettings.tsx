import {
  PrefButton,
  PrefGroup,
  PrefItem,
  PrefSwitch,
  Prefs,
  PrefTime,
} from "@web/components/Settings/Pref";
import { useUi } from "@web/components/Shell/ui";
import { BrowserNotifier } from "@web/reminders/browser";
import { DEFAULT_SUMMARY_TIME } from "@web/reminders/daily";
import { useReminders } from "@web/reminders/hooks";
import {
  type Access,
  alarmAccess,
  openAlarmSettings,
  openNotificationChannel,
  openNotificationSettings,
} from "@web/reminders/mobile";
import { reminderOptions, summaryTime } from "@web/reminders/options";
import { autostart } from "@web/reminders/tray";
import { SETTINGS } from "@web/store/types";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useEffect, useState, useSyncExternalStore } from "react";
import {
  LuAlarmClock,
  LuBatteryMedium,
  LuBatteryWarning,
  LuBellOff,
  LuBellRing,
  LuCalendarClock,
  LuClock,
  LuMoon,
  LuPower,
  LuSmartphone,
  LuVolume2,
} from "react-icons/lu";

const noDeliveryUpdates = () => () => undefined;
const noDeliveryFailure = () => false;

/** The time all-day tasks ring, notification permission, start on login, and the next ring. */
export function RemindersSettings() {
  const workspace = useWorkspace();
  const { settings } = useWorkspaceState();
  const { run } = useUi();
  const value = useReminders();
  const [permission, setPermission] = useState<NotificationPermission | null>();
  const [login, setLogin] = useState<boolean | null>(null);
  const [access, setAccess] = useState<Access | null>();
  const reminderSettings = settings.find((row) => row.id === SETTINGS);
  const { time = "09:00:00", quietHours } = reminderOptions(reminderSettings);
  const daily = summaryTime(reminderSettings);
  // The desktop app always notifies; browsers and phones ask first.
  const desktop = value?.platform === "desktop";
  const mobile = value?.platform === "mobile";
  const notifier = value?.notifier;
  const browser = notifier instanceof BrowserNotifier ? notifier : undefined;
  const unavailable = useSyncExternalStore(
    browser?.subscribeDelivery ?? noDeliveryUpdates,
    browser?.deliveryUnavailable ?? noDeliveryFailure,
    noDeliveryFailure
  );

  useEffect(() => {
    if (!notifier || desktop) return;
    let live = true;
    // Read again on return from the system settings, where the person may turn them on.
    const read = () => {
      notifier.permission().then(
        (next) => live && setPermission(next),
        () => live && setPermission(null)
      );
    };
    read();
    const visible = () => {
      if (document.visibilityState === "visible") read();
    };
    document.addEventListener("visibilitychange", visible);
    return () => {
      live = false;
      document.removeEventListener("visibilitychange", visible);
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

  // Android: alarms need the lock screen and exact times; the person may grant them in the
  // system settings and come back.
  useEffect(() => {
    if (!mobile) return;
    let live = true;
    const read = () => {
      alarmAccess().then((next) => live && setAccess(next));
    };
    read();
    const visible = () => {
      if (document.visibilityState === "visible") read();
    };
    document.addEventListener("visibilitychange", visible);
    return () => {
      live = false;
      document.removeEventListener("visibilitychange", visible);
    };
  }, [mobile]);

  const allow = async () => {
    if (notifier) await run(async () => setPermission(await notifier.request()));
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
      <PrefGroup title="Reminders">
        <PrefTime
          icon={<LuClock aria-hidden size={24} />}
          title="Reminder Time for All-Day Tasks"
          value={time.slice(0, 5)}
          onChange={(next) => run(() => workspace.setReminderTime(`${next}:00`))}
        />
        <PrefSwitch
          icon={<LuMoon aria-hidden size={24} />}
          title="Quiet Hours"
          summary="Reminders due during quiet hours ring when the window ends."
          checked={quietHours !== undefined}
          onChange={(on) =>
            run(() =>
              workspace.setQuietHours(on ? { start: "22:00:00", end: "07:00:00" } : undefined)
            )
          }
        />
        {quietHours && (
          <>
            <PrefTime
              title="Quiet Hours Start"
              value={quietHours.start.slice(0, 5)}
              onChange={(next) =>
                run(() => workspace.setQuietHours({ ...quietHours, start: `${next}:00` }))
              }
            />
            <PrefTime
              title="Quiet Hours End"
              value={quietHours.end.slice(0, 5)}
              onChange={(next) =>
                run(() => workspace.setQuietHours({ ...quietHours, end: `${next}:00` }))
              }
            />
          </>
        )}
        <PrefSwitch
          icon={<LuCalendarClock aria-hidden size={24} />}
          title="Daily Summary"
          summary="See today’s and overdue tasks in a morning notification."
          checked={daily !== undefined}
          onChange={(on) =>
            run(() => workspace.setDailySummaryTime(on ? DEFAULT_SUMMARY_TIME : undefined))
          }
        />
        {daily && (
          <PrefTime
            title="Daily Summary Time"
            value={daily.slice(0, 5)}
            onChange={(next) => run(() => workspace.setDailySummaryTime(`${next}:00`))}
          />
        )}
        {unavailable && (
          <PrefItem
            icon={<LuBellOff aria-hidden size={24} />}
            title="Notifications Unavailable"
            summary="Taskies cannot deliver notifications in this browser right now. Reload Taskies or try another browser."
          />
        )}
        {!desktop && !mobile && !unavailable && permission === "default" && (
          <PrefButton
            icon={<LuBellRing aria-hidden size={24} />}
            tone="accent"
            title="Allow Notifications"
            summary="Notifications are off until you allow them"
            onClick={allow}
          />
        )}
        {!desktop && !mobile && !unavailable && permission === "denied" && (
          <PrefItem
            icon={<LuBellOff aria-hidden size={24} />}
            title="Notifications Are Blocked"
            summary="Allow them for this site in your browser settings."
          />
        )}
        {desktop && login !== null && (
          <PrefSwitch
            icon={<LuPower aria-hidden size={24} />}
            title="Start Taskies When You Log In"
            checked={login}
            onChange={toggleLogin}
          />
        )}
        <PrefItem
          icon={<LuCalendarClock aria-hidden size={24} />}
          title="Next Reminder"
          summary={next ? nextLabel(next) : "No reminders this week"}
        />
      </PrefGroup>
      {mobile && <AndroidDeliveryStatus permission={permission} access={access} allow={allow} />}
      {access?.notificationChannels && (
        <PrefGroup title="Sound and Vibration">
          <PrefButton
            icon={<LuVolume2 aria-hidden size={24} />}
            title="Reminder Notifications"
            onClick={() => run(() => openNotificationChannel("reminders"))}
          />
          <PrefButton
            icon={<LuAlarmClock aria-hidden size={24} />}
            title="Ringing Alarms"
            onClick={() => run(() => openNotificationChannel("alarms"))}
          />
          <PrefButton
            icon={<LuCalendarClock aria-hidden size={24} />}
            title="Daily Summary Notifications"
            onClick={() => run(() => openNotificationChannel("dailySummary"))}
          />
        </PrefGroup>
      )}
    </Prefs>
  );
}

/**
 * Reports Android's current permission settings. A check can be pending or fail, and the
 * platform can report separate restrictions even when notifications are allowed.
 */
function AndroidDeliveryStatus({
  permission,
  access,
  allow,
}: {
  permission: NotificationPermission | null | undefined;
  access: Access | null | undefined;
  allow: () => Promise<void>;
}) {
  const { run } = useUi();
  return (
    <PrefGroup title="Delivery Status">
      <AndroidNotificationStatus permission={permission} allow={allow} />
      {!access ? (
        <PrefItem
          title={access === undefined ? "Checking Android Access…" : "Android Access Unavailable"}
          summary={
            access === null
              ? "Taskies could not read the system alarm or background settings."
              : undefined
          }
        />
      ) : (
        <>
          {access.exact ? (
            <PrefItem
              icon={<LuAlarmClock aria-hidden size={24} />}
              title="Exact Alarms"
              summary="Allowed by Android."
            />
          ) : (
            <PrefButton
              icon={<LuAlarmClock aria-hidden size={24} />}
              tone="accent"
              title="Allow Alarms and Reminders"
              summary="Without it, reminders may ring late"
              onClick={() => run(() => openAlarmSettings("exact"))}
            />
          )}
          {access.fullScreen ? (
            <PrefItem
              icon={<LuSmartphone aria-hidden size={24} />}
              title="Lock Screen Alarms"
              summary="Allowed by Android."
            />
          ) : (
            <PrefButton
              icon={<LuSmartphone aria-hidden size={24} />}
              tone="accent"
              title="Show Alarms on the Lock Screen"
              summary="Reminders that ring until dismissed need this to fill the screen"
              onClick={() => run(() => openAlarmSettings("fullScreen"))}
            />
          )}
          {access.backgroundRestricted ? (
            <PrefButton
              icon={<LuBatteryWarning aria-hidden size={24} />}
              title="Check Background Access"
              summary="Android is restricting Taskies in the background. In App Info, open Battery and allow background use so reminders can ring when Taskies is closed."
              onClick={() => run(() => openAlarmSettings("background"))}
            />
          ) : (
            <PrefItem
              icon={<LuBatteryMedium aria-hidden size={24} />}
              title="Background Access"
              summary={
                access.backgroundRestricted === false
                  ? "Android reports no restriction."
                  : "This Android version does not report background restrictions."
              }
            />
          )}
        </>
      )}
    </PrefGroup>
  );
}

function AndroidNotificationStatus({
  permission,
  allow,
}: {
  permission: NotificationPermission | null | undefined;
  allow: () => Promise<void>;
}) {
  const { run } = useUi();
  switch (permission) {
    case "default":
      return (
        <PrefButton
          icon={<LuBellRing aria-hidden size={24} />}
          tone="accent"
          title="Allow Notifications"
          summary="Notifications are off until you allow them"
          onClick={allow}
        />
      );
    case "denied":
      return (
        <PrefButton
          icon={<LuBellOff aria-hidden size={24} />}
          tone="accent"
          title="Notifications are off"
          summary="Reminders will not ring. Turn notifications on for Taskies in your phone's settings."
          onClick={() => run(openNotificationSettings)}
        />
      );
    case "granted":
      return (
        <PrefItem
          icon={<LuBellRing aria-hidden size={24} />}
          title="Notifications"
          summary="Allowed by Android."
        />
      );
    case undefined:
      return <PrefItem title="Checking Notification Permission…" />;
    case null:
      return (
        <PrefItem
          title="Notification Permission Unavailable"
          summary="Taskies could not read Android’s notification permission."
        />
      );
  }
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
