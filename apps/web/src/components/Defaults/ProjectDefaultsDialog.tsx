import { appDefaults, type Project } from "@taskies/wasm";
import { DefaultsForm } from "@web/components/Defaults/DefaultsForm";
import { Dialog } from "@web/components/Dialog/Dialog";
import { useUi } from "@web/components/Shell/ui";
import { inherited } from "@web/views/defaults";
import { useWorkspace } from "@web/workspace/hooks";
import { useMemo } from "react";

type ProjectDefaultsDialogProps = {
  open: boolean;
  project: Project;
  onClose: () => void;
};

/** A project's own task defaults; unset fields use the global defaults from Settings. */
export function ProjectDefaultsDialog({ open, project, onClose }: ProjectDefaultsDialogProps) {
  const workspace = useWorkspace();
  const { run } = useUi();
  const global = workspace.settings().defaults;
  const base = useMemo(() => inherited([global, appDefaults()]), [global]);
  const value = project.defaults ?? {};

  return (
    <Dialog
      open={open}
      onClose={onClose}
      label={`Defaults for ${project.name}`}
      className="md:w-[min(40rem,calc(100vw-2rem))]"
    >
      <div className="flex max-h-[85vh] flex-col">
        <div className="border-b border-line px-5 pt-4 pb-3">
          <h2 className="text-base font-bold">Defaults for {project.name}</h2>
          <p className="mt-1 text-sm text-muted">
            Tasks added to this project start with these values. Unset rows use the global defaults.
          </p>
        </div>
        <div className="overflow-y-auto px-3 py-4 sm:px-5">
          <DefaultsForm
            value={value}
            base={base}
            fallback="global default"
            onChange={(next) =>
              run(() =>
                workspace.setProjectDefaults(project.id, Object.keys(next).length ? next : null)
              )
            }
          />
        </div>
        <div className="sheet-actions justify-between border-t border-line px-5 py-3">
          <button
            type="button"
            className="secondary-button"
            disabled={!project.defaults}
            onClick={() => run(() => workspace.setProjectDefaults(project.id, null))}
          >
            Use global defaults
          </button>
          <button type="button" data-autofocus className="primary-button" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </Dialog>
  );
}
