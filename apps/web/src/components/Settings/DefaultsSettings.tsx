import { appDefaults } from "@taskies/wasm";
import { DefaultsForm } from "@web/components/Defaults/DefaultsForm";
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
        New tasks start with these values. A project's own defaults, the view you add from, and what
        you type in quick add come first. Changing a default never changes existing tasks.
      </p>
      <DefaultsForm
        value={defaults}
        base={base}
        fallback="app default"
        pickProject
        onChange={(next) => run(() => workspace.setDefaults(next))}
      />
    </section>
  );
}
