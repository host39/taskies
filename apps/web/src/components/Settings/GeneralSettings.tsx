import { LookSettings } from "@web/components/Settings/LookSettings";
import { RemindersSettings } from "@web/components/Settings/RemindersSettings";
import { TimeSettings } from "@web/components/Settings/TimeSettings";

/** Settings, "General": the look, reminders and time tracking, one titled group each. */
export function GeneralSettings() {
  return (
    <div className="pref-page">
      <LookSettings />
      <RemindersSettings />
      <TimeSettings />
    </div>
  );
}
