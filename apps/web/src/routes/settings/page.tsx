import { appDefaults } from "@taskies/wasm";
import { AccountsSettings } from "@web/components/Accounts/AccountsSettings";
import { BackupSettings } from "@web/components/Backup/BackupSettings";
import { DefaultsForm } from "@web/components/Defaults/DefaultsForm";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { useUi } from "@web/components/Shell/ui";
import { ViewHeader } from "@web/components/View/ViewHeader";
import { SETTINGS } from "@web/store/types";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useMemo } from "react";
import { LuRotateCcw } from "react-icons/lu";

/**
 * App settings: sync accounts (#4), task defaults (#8), time tracking (#17), then backup and
 * restore (#11).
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
      <BackupSettings />
    </div>
  );
}
