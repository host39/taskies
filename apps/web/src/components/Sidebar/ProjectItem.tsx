import type { Project } from "@taskies/wasm";
import { ConfirmDialog } from "@web/components/Dialog/ConfirmDialog";
import { useUi } from "@web/components/Shell/ui";
import { ProjectMenu } from "@web/components/Sidebar/ProjectMenu";
import { projectPath } from "@web/routes/path";
import { useWorkspace } from "@web/workspace/hooks";
import { type FormEvent, useState } from "react";
import { LuHash } from "react-icons/lu";
import { NavLink, useMatch, useNavigate } from "react-router-dom";

type ProjectItemProps = {
  project: Project;
  count: number;
};

/** A project in the sidebar, with a menu to rename or delete it. */
export function ProjectItem({ project, count }: ProjectItemProps) {
  const workspace = useWorkspace();
  const { run } = useUi();
  const navigate = useNavigate();
  const here = useMatch(projectPath(project.id)) !== null;
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(project.name);
  const [deleting, setDeleting] = useState(false);

  const rename = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!renaming) return;
    setRenaming(false);
    if (name.trim() && name.trim() !== project.name) {
      await run(() => workspace.renameProject(project.id, name.trim()));
    }
  };

  const remove = async () => {
    setDeleting(false);
    if (here) navigate("/inbox");
    await run(() => workspace.deleteProject(project.id));
  };

  if (renaming) {
    return (
      <li className="px-1">
        <form onSubmit={rename}>
          <input
            // biome-ignore lint/a11y/noAutofocus: the field appears because the user chose Rename
            autoFocus
            aria-label="Project name"
            className="text-field py-1.5"
            value={name}
            maxLength={120}
            onFocus={(event) => event.target.select()}
            onChange={(event) => setName(event.target.value)}
            onBlur={() => rename()}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                setName(project.name);
                setRenaming(false);
              }
            }}
          />
        </form>
      </li>
    );
  }

  return (
    <li className="group relative">
      <NavLink
        to={projectPath(project.id)}
        className={({ isActive }) =>
          `nav-item pr-9 ${isActive ? "bg-active font-semibold text-accent-text" : "text-fg"}`
        }
      >
        <LuHash aria-hidden size={16} className="text-muted" />
        <span className="flex-1 truncate">{project.name}</span>
        {count > 0 && (
          <span className="text-xs text-muted">
            <span className="sr-only">, open tasks: </span>
            {count}
          </span>
        )}
      </NavLink>
      <div className="absolute top-0.5 right-0.5">
        <ProjectMenu
          name={project.name}
          onRename={() => {
            setName(project.name);
            setRenaming(true);
          }}
          onDelete={() => setDeleting(true)}
        />
      </div>
      <ConfirmDialog
        open={deleting}
        title="Delete project?"
        confirm="Delete"
        onConfirm={remove}
        onCancel={() => setDeleting(false)}
      >
        <p>
          <strong className="text-fg">{project.name}</strong> and all of its tasks will be deleted.
        </p>
      </ConfirmDialog>
    </li>
  );
}
