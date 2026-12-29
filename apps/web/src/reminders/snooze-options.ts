import { planSnooze, type SnoozeChoice } from "@taskies/wasm";
import { localDateTime } from "@web/views/dates";

const MINUTE = 60_000;

/** Use an elapsed duration or choose the first occurrence of a valid future civil time. */
export function snoozeDeadline(
  choice: SnoozeChoice,
  now: number,
  reminderTime: string
): number | undefined {
  if (!Number.isSafeInteger(now)) return undefined;
  const target = planSnooze(choice, localDateTime(new Date(now)), reminderTime);
  if (!target) return undefined;
  const deadline =
    target.kind === "elapsed" ? now + target.minutes * MINUTE : Date.parse(target.at);
  if (!Number.isSafeInteger(deadline) || deadline <= now) return undefined;
  // Date moves nonexistent local times forward. Let the person choose an existing time.
  if (target.kind === "local" && localDateTime(new Date(deadline)) !== target.at) return undefined;
  return deadline;
}
