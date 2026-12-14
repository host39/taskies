import { PrefGroup, PrefSwitch, Prefs } from "@web/components/Settings/Pref";
import { useUi } from "@web/components/Shell/ui";
import { SETTINGS } from "@web/store/types";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { LuTimer } from "react-icons/lu";

/** Settings, "General", the time tracking group (#17): whether several timers may run at once. */
export function TimeSettings() {
  const workspace = useWorkspace();
  const { settings } = useWorkspaceState();
  const { run } = useUi();
  const parallel = settings.find((item) => item.id === SETTINGS)?.parallelTimers ?? false;

  return (
    <Prefs>
      <PrefGroup title="Time Tracking">
        <PrefSwitch
          icon={<LuTimer aria-hidden size={24} />}
          title="Allow Parallel Timers"
          summary={
            parallel ? "Several timers can run at once" : "Starting a timer stops the running one"
          }
          checked={parallel}
          onChange={(on) => run(() => workspace.setParallelTimers(on))}
        />
      </PrefGroup>
    </Prefs>
  );
}
