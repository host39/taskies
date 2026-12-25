import type { Project } from "@taskies/wasm";
import { hiddenProjects, setHiddenProjects } from "@web/assistant/assistant";
import { Dialog } from "@web/components/Dialog/Dialog";
import { useUi } from "@web/components/Shell/ui";
import { copyShowLater } from "@web/components/View/later";
import { projectPath } from "@web/routes/path";
import { useProjectAccounts, useSyncState } from "@web/sync/hooks";
import { canVerify } from "@web/sync/transfers";
import { useWorkspace } from "@web/workspace/hooks";
import { type FormEvent, useId, useState } from "react";
import { useNavigate } from "react-router-dom";

type AccountDialogProps = {
  open: boolean;
  project: Project;
  onClose: () => void;
};

export function AccountDialog({ open, project, onClose }: AccountDialogProps) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      label={`Move ${project.name} to an Account`}
      className="md:w-[min(26rem,calc(100vw-2rem))]"
    >
      <Choice project={project} onClose={onClose} />
    </Dialog>
  );
}

function description(
  unchanged: boolean,
  copy: boolean,
  source: boolean,
  destination: boolean
): string {
  if (unchanged) return "Choose where to keep this project and its tasks.";
  if (copy)
    return "Calendar accounts can’t verify every field and attachment. The original project will stay in its account.";
  if (source && destination)
    return "Both copies stay visible until the new account confirms the project, its tasks and every attachment.";
  if (source)
    return "The project and its tasks will stay on this device. The old account will remove them at the next sync.";
  return "The project, its sub-projects and their tasks will sync to the selected account.";
}

function Choice({ project, onClose }: { project: Project; onClose: () => void }) {
  const workspace = useWorkspace();
  const navigate = useNavigate();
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

  const source = accounts.find(({ id }) => id === project.account);
  const destination = accounts.find(({ id }) => id === target);
  const copy =
    source &&
    destination &&
    source.id !== destination.id &&
    (!canVerify(source) || !canVerify(destination));

  const move = (event: FormEvent) => {
    event.preventDefault();
    onClose();
    if (target === (project.account ?? "")) return;
    run(async () => {
      const moved = await workspace.moveToAccount(project.id, target || null, (projects) => {
        const hidden = hiddenProjects();
        const copies = [...projects]
          .filter(([source]) => hidden.has(source))
          .map(([, copy]) => copy);
        if (copies.length) setHiddenProjects([...hidden, ...copies]);
        copyShowLater(projects);
      });
      if (moved !== project.id) navigate(projectPath(moved), { replace: true });
    });
  };

  return (
    <form onSubmit={move} className="space-y-3 p-5">
      <h2 className="text-base font-bold">
        {copy ? "Copy" : "Move"} {project.name} to an Account
      </h2>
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
          <option value="">This Device Only</option>
          {options.map((account) => (
            <option key={account.id} value={account.id}>
              {account.name}
            </option>
          ))}
        </select>
      </div>
      <p className="text-xs text-muted">
        {description(
          target === (project.account ?? ""),
          Boolean(copy),
          Boolean(source),
          Boolean(destination)
        )}
      </p>
      <div className="sheet-actions pt-2">
        <button type="button" className="secondary-button" onClick={onClose}>
          Cancel
        </button>
        <button
          type="submit"
          className="primary-button"
          disabled={target === (project.account ?? "")}
        >
          {copy ? "Copy" : "Move"}
        </button>
      </div>
    </form>
  );
}
