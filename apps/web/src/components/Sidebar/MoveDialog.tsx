import type { Project } from "@taskies/wasm";
import { Dialog } from "@web/components/Dialog/Dialog";
import { useUi } from "@web/components/Shell/ui";
import { projectAccounts } from "@web/sync/outbox";
import { lastProject } from "@web/views/order";
import { moveTargets } from "@web/views/projects";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { type FormEvent, useId, useState } from "react";

type MoveDialogProps = {
  open: boolean;
  project: Project;
  onClose: () => void;
};

/** "Move to": the top level or inside another project. */
export function MoveDialog({ open, project, onClose }: MoveDialogProps) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      label={`Move ${project.name}`}
      className="md:w-[min(24rem,calc(100vw-2rem))]"
    >
      <Choice project={project} onClose={onClose} />
    </Dialog>
  );
}

function Choice({ project, onClose }: { project: Project; onClose: () => void }) {
  const workspace = useWorkspace();
  const { projects } = useWorkspaceState();
  const { run } = useUi();
  const [target, setTarget] = useState(project.parentId ?? "");
  const fieldId = useId();
  // Only within the project's own account: "Move to account" moves between accounts.
  const owner = projectAccounts(projects);
  const targets = moveTargets(projects, project.id).filter(
    (option) => option.id === null || owner.get(option.id) === owner.get(project.id)
  );

  const move = (event: FormEvent) => {
    event.preventDefault();
    onClose();
    const parentId = target || null;
    if (parentId === project.parentId) return;
    run(() =>
      workspace.updateProject(project.id, {
        parentId,
        order: lastProject(projects, project.id, parentId),
      })
    );
  };

  return (
    <form onSubmit={move} className="space-y-3 p-5">
      <h2 className="text-base font-bold">Move {project.name}</h2>
      <div>
        <label htmlFor={fieldId} className="field-label">
          Move to
        </label>
        <select
          id={fieldId}
          data-autofocus
          className="text-field"
          value={target}
          onChange={(event) => setTarget(event.target.value)}
        >
          {targets.map((option) => (
            <option key={option.id ?? ""} value={option.id ?? ""}>
              {option.name}
            </option>
          ))}
        </select>
      </div>
      <div className="flex justify-end gap-2 pt-2">
        <button type="button" className="secondary-button" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" className="primary-button">
          Move
        </button>
      </div>
    </form>
  );
}
