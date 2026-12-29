// What a reminder needs before it can ring (#109): notifications on every platform but the
// desktop app, and on Android the "Alarms and reminders" access (exact alarms) and, for the
// ringing modes, the lock screen. The app asks when a person sets their first reminder instead
// of waiting for them to find Settings, and says on the reminder what is still missing.

import type { ReminderMode } from "@taskies/wasm";
import type { Access, AlarmPermission } from "@web/reminders/mobile";
import type { Memory, Notifier } from "@web/reminders/reminders";

/** Set once the app has opened the "Alarms and reminders" setting by itself. */
const EXACT = "taskies.reminders.exactAsked";

/** What is missing for reminders to ring on this device. */
export type Missing = "notifications" | "blocked" | "exact" | "fullScreen";

export type AskDeps = {
  notifier: Notifier;
  /** The Android alarm access, or `null` elsewhere. */
  access: () => Promise<Access | null>;
  /** Opens the Android setting that grants `kind`. */
  open: (kind: AlarmPermission) => Promise<void>;
  memory: Memory | undefined;
};

/**
 * Asks for what reminders need: the notification dialog while it can still show, then, once
 * notifications are on, the Android "Alarms and reminders" setting (once per device; after that
 * the reminder offers it). Returns the notification permission.
 */
export async function ask({
  notifier,
  access,
  open,
  memory,
}: AskDeps): Promise<NotificationPermission> {
  let permission = await notifier.permission();
  if (permission === "default") permission = await notifier.request();
  if (permission !== "granted") return permission;
  const alarms = await access();
  if (alarms && !alarms.exact && !memory?.getItem(EXACT)) {
    memory?.setItem(EXACT, "1");
    await open("exact");
  }
  return permission;
}

/** What keeps reminders in `mode` from ringing, most important first. */
export function missing(
  permission: NotificationPermission | null,
  access: Access | null,
  mode: ReminderMode | undefined
): Missing[] {
  const result: Missing[] = [];
  if (permission === "default") result.push("notifications");
  if (permission === "denied") result.push("blocked");
  // Without notifications, alarm access changes nothing.
  if (permission !== "granted" || !access) return result;
  if (!access.exact) result.push("exact");
  if (!access.fullScreen && mode !== undefined && mode !== "once") result.push("fullScreen");
  return result;
}
