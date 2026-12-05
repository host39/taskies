import { appDefaults } from "@taskies/wasm";
import { DefaultsForm } from "@web/components/Defaults/DefaultsForm";
import { PrefButton, PrefGroup, Prefs } from "@web/components/Settings/Pref";
import { useUi } from "@web/components/Shell/ui";
import { SETTINGS } from "@web/store/types";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useMemo } from "react";
import { LuRotateCcw } from "react-icons/lu";

/** Settings, "Task defaults" (#8): the values new tasks start with, and a reset. */
export function DefaultsSettings() {
  const workspace = useWorkspace();
  const { settings } = useWorkspaceState();
  const { run } = useUi();
  const base = useMemo(() => appDefaults(), []);
  const defaults = settings.find((item) => item.id === SETTINGS)?.defaults ?? {};
  const changed = Object.keys(defaults).length > 0;

  return (
    <Prefs>
      <DefaultsForm
        value={defaults}
        base={base}
        fallback="app default"
        pickProject
        onChange={(next) => run(() => workspace.setDefaults(next))}
      />
      <PrefGroup
        label="Reset"
        note="New tasks start with these values. A project's defaults, the view you add from, and quick add come first. Changing a default never changes existing tasks."
      >
        <PrefButton
          icon={<LuRotateCcw aria-hidden size={24} />}
          title="Reset to app defaults"
          summary={changed ? "Forget every value set here" : "Every value is the app default"}
          disabled={!changed}
          onClick={() => run(() => workspace.resetDefaults())}
        />
      </PrefGroup>
    </Prefs>
  );
}
