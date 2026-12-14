import { LookSettings } from "@web/components/Settings/LookSettings";
import { RemindersSettings } from "@web/components/Settings/RemindersSettings";
import { SearchSettings } from "@web/components/Settings/SearchSettings";
import { TimeSettings } from "@web/components/Settings/TimeSettings";

/** Settings, "General": the look, reminders, time tracking and search history, one titled group each. */
export function GeneralSettings() {
  return (
    <div className="pref-page">
      <LookSettings />
      <RemindersSettings />
      <TimeSettings />
      <SearchSettings />
    </div>
  );
}
