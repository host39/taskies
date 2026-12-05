import type { Project } from "@taskies/wasm";
import { Dialog } from "@web/components/Dialog/Dialog";
import { useUi } from "@web/components/Shell/ui";
import { useProjectAccounts, useSyncState } from "@web/sync/hooks";
import { useWorkspace } from "@web/workspace/hooks";
import { type FormEvent, useId, useState } from "react";

type AccountDialogProps = {
  open: boolean;
  project: Project;
  onClose: () => void;
};

/**
 * "Move to account": the project, its sub-projects and their tasks go to another account (or
 * stay only on this device). The next sync stores them there and deletes them from the old one.
 */
export function AccountDialog({ open, project, onClose }: AccountDialogProps) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      label={`Move ${project.name} to an account`}
      className="md:w-[min(26rem,calc(100vw-2rem))]"
    >
      <Choice project={project} onClose={onClose} />
    </Dialog>
  );
}

function Choice({ project, onClose }: { project: Project; onClose: () => void }) {
  const workspace = useWorkspace();
  const { accounts } = useSyncState();
  const targets = new Set(useProjectAccounts().map((account) => account.id));
  const { run } = useUi();
  const [target, setTarget] = useState(project.account ?? "");
  const fieldId = useId();
  // Moving into a CalDAV account makes a task list for the project there and pushes its tasks;
  // while a Taskies account encrypts, CalDAV accounts are left out (`docs/e2ee.md`).
  const options = accounts.filter(
    (account) => targets.has(account.id) || account.id === project.account
  );

  const move = (event: FormEvent) => {
    event.preventDefault();
    onClose();
    if (target === (project.account ?? "")) return;
    run(() => workspace.moveToAccount(project.id, target || null));
  };

  return (
    <form onSubmit={move} className="space-y-3 p-5">
      <h2 className="text-base font-bold">Move {project.name} to an account</h2>
      <div>
        <label htmlFor={fieldId} className="field-label">
          Account
        </label>
        <select
          id={fieldId}
          data-autofocus
          className="text-field"
          value={target}
          onChange={(event) => setTarget(event.target.value)}
        >
          <option value="">This device only</option>
          {options.map((account) => (
            <option key={account.id} value={account.id}>
              {account.name}
            </option>
          ))}
        </select>
      </div>
      <p className="text-xs text-muted">
        Its sub-projects and tasks move with it. The old account deletes them at the next sync. A
        CalDAV account gets a new task list for each project; sections, time entries and attachments
        stay on this device.
      </p>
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
