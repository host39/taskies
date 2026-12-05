import { useAssistant } from "@web/assistant/hooks";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { ACCENT_LABEL } from "@web/components/Settings/AccentChoice";
import { GROUPS, SECTIONS, type SectionId } from "@web/components/Settings/sections";
import { THEME_LABEL } from "@web/components/Settings/ThemeChoice";
import { ViewHeader } from "@web/components/View/ViewHeader";
import { useReminders } from "@web/reminders/hooks";
import { settingsPath } from "@web/routes/path";
import { SETTINGS } from "@web/store/types";
import { useSyncState } from "@web/sync/hooks";
import { readAccent, readTheme } from "@web/theme";
import { APP_VERSION } from "@web/version";
import { useWorkspaceState } from "@web/workspace/hooks";
import { LuChevronRight } from "react-icons/lu";
import { Link } from "react-router-dom";

/**
 * Settings: cards of rows, each opening one section on its own page (`/settings/<section>`):
 * accounts (#4), look and feel, reminders (#7), task defaults (#8), time tracking (#17),
 * the AI helper (#14), AI apps on desktop, backup and restore (#11), and about.
 */
export default function SettingsPage() {
  const summary = useSummaries();
  const desktop = useReminders()?.platform === "desktop";
  const groups = GROUPS.map((group) => group.filter((id) => id !== "ai-apps" || desktop)).filter(
    (group) => group.length > 0
  );

  return (
    <div className="pb-16">
      <PageTitle page="Settings" />
      <ViewHeader title="Settings" />
      <nav aria-label="Settings" className="flex flex-col gap-4">
        {groups.map((group) => (
          <div key={group.join()} className="card-group">
            {group.map((id) => {
              const { title, Icon } = SECTIONS[id];
              return (
                <Link key={id} to={settingsPath(id)} className="card-row">
                  <Icon aria-hidden size={22} className="shrink-0 text-accent-text" />
                  <span className="min-w-0 flex-1">
                    <span className="block">{title}</span>
                    {summary[id] && (
                      <span className="block truncate text-sm text-muted">{summary[id]}</span>
                    )}
                  </span>
                  <LuChevronRight aria-hidden size={20} className="shrink-0 text-faint" />
                </Link>
              );
            })}
          </div>
        ))}
      </nav>
    </div>
  );
}

/** One short line per row: what the section holds now. */
function useSummaries(): Partial<Record<SectionId, string>> {
  const { accounts } = useSyncState();
  const { settings } = useWorkspaceState();
  const providers = useAssistant()?.providers?.list().providers.length ?? 0;
  const row = settings.find((item) => item.id === SETTINGS);
  const custom = Object.keys(row?.defaults ?? {}).length;
  const time = (row?.reminderTime ?? "09:00:00").slice(0, 5);

  return {
    accounts: count(accounts.length, "account", "No accounts, all on this device"),
    look: `${ACCENT_LABEL[readAccent()]}, ${THEME_LABEL[readTheme()].toLowerCase()} theme`,
    reminders: `All-day tasks at ${clock(time)}`,
    defaults: custom ? count(custom, "custom value", "") : "App defaults",
    time: row?.parallelTimers ? "Parallel timers" : "One timer at a time",
    assistant: count(providers, "provider", "Not set up"),
    "ai-apps": "Let AI apps on this computer use Taskies",
    backup: "Download or import a backup",
    about: `Version ${APP_VERSION}`,
  };
}

/** "1 account", "3 accounts", or `none` for zero. */
function count(value: number, noun: string, none: string): string {
  if (value === 0) return none;
  return `${value} ${noun}${value === 1 ? "" : "s"}`;
}

/** "09:00" as the device shows times ("9:00 AM" or "09:00"). */
function clock(time: string): string {
  return new Date(`2000-01-01T${time}:00`).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
}
