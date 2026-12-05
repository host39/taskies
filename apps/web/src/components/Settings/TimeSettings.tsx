import { useUi } from "@web/components/Shell/ui";
import { SETTINGS } from "@web/store/types";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";

/** Settings, "Time tracking" (#17): whether several timers may run at once. */
export function TimeSettings() {
  const workspace = useWorkspace();
  const { settings } = useWorkspaceState();
  const { run } = useUi();
  const row = settings.find((item) => item.id === SETTINGS);

  return (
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
  );
}
