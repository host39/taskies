import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { Project } from "@taskies/wasm";
import { ProjectDefaultsDialog } from "@web/components/Defaults/ProjectDefaultsDialog";
import { ConfirmDialog } from "@web/components/Dialog/ConfirmDialog";
import { useDragging } from "@web/components/Drag/useDragging";
import { Menu } from "@web/components/Menu/Menu";
import { ColorDialog } from "@web/components/Pickers/ColorDialog";
import { toggleCollapsed } from "@web/components/Shell/collapsed";
import { useUi } from "@web/components/Shell/ui";
import { AccountDialog } from "@web/components/Sidebar/AccountDialog";
import { AddProject } from "@web/components/Sidebar/AddProject";
import { MoveDialog } from "@web/components/Sidebar/MoveDialog";
import { projectPath } from "@web/routes/path";
import { useSyncState } from "@web/sync/hooks";
import { colorHex } from "@web/views/colors";
import { dragId } from "@web/views/drag";
import { useWorkspace } from "@web/workspace/hooks";
import { type CSSProperties, type FormEvent, useState } from "react";
import {
  LuChevronDown,
  LuCloud,
  LuFolderInput,
  LuFolderPlus,
  LuGripVertical,
  LuPalette,
  LuPencil,
  LuSlidersHorizontal,
  LuTrash2,
} from "react-icons/lu";
import { NavLink, useMatch, useNavigate } from "react-router-dom";

type ProjectItemProps = {
  project: Project;
  count: number;
  depth: number;
  /** How many sub-projects it has; a chevron collapses them. */
  subprojects: number;
  collapsed: boolean;
};

type Dialog = "delete" | "color" | "move" | "account" | "defaults" | null;

/** Indentation per sub-project level, in pixels. */
const INDENT = 16;

/** A project in the sidebar: drag to reorder, drop a task on it to move the task there. */
export function ProjectItem({ project, count, depth, subprojects, collapsed }: ProjectItemProps) {
  const workspace = useWorkspace();
  const { run } = useUi();
  const navigate = useNavigate();
  const dragging = useDragging();
  const { accounts } = useSyncState();
  const nativeList = accounts.some(
    (account) => account.id === project.account && account.kind === "davx"
  );
  const here = useMatch(projectPath(project.id)) !== null;
  const [renaming, setRenaming] = useState(false);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState(project.name);
  const [dialog, setDialog] = useState<Dialog>(null);
  const sortable = useSortable({
    id: dragId("project", project.id),
    data: { type: "project", id: project.id, label: project.name },
  });
  const target = sortable.isOver && dragging?.type === "task";

  const rename = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!renaming) return;
    setRenaming(false);
    if (name.trim() && name.trim() !== project.name) {
      await run(() => workspace.renameProject(project.id, name.trim()));
    }
  };

  const remove = async () => {
    setDialog(null);
    if (here) navigate("/inbox");
    await run(() => workspace.deleteProject(project.id));
  };

  // The nesting depth sets the left padding (`.project-indent` in main.css); phones start wider.
  const indent = { "--indent": `${depth * INDENT}px` } as CSSProperties;

  return (
    <li
      ref={sortable.setNodeRef}
      style={{
        transform: CSS.Translate.toString(sortable.transform),
        transition: sortable.transition,
      }}
      className={sortable.isDragging ? "opacity-40" : undefined}
    >
      {renaming ? (
        <form onSubmit={rename} className="px-1" style={{ paddingLeft: 4 + depth * INDENT }}>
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
      ) : (
        <div className="group relative" {...sortable.listeners}>
          <button
            ref={sortable.setActivatorNodeRef}
            type="button"
            className="drag-handle absolute top-1.5 -left-3 w-3"
            {...sortable.attributes}
            aria-label={`Move project ${project.name}`}
          >
            <LuGripVertical aria-hidden size={14} />
          </button>
          <NavLink
            to={projectPath(project.id)}
            style={indent}
            className={({ isActive }) =>
              `nav-item project-indent ${subprojects ? "pr-16" : "pr-9"} ${target ? "bg-active ring-2 ring-accent ring-inset" : isActive ? "bg-active font-semibold text-accent-text" : "text-fg"}`
            }
          >
            <span
              aria-hidden
              className="inline-flex size-[18px] shrink-0 items-center justify-center"
            >
              <span
                className="size-2.5 rounded-full"
                style={{ background: colorHex(project.color) }}
              />
            </span>
            <span className="flex-1 truncate">{project.name}</span>
            {count > 0 && (
              <span className="nav-count">
                <span className="sr-only">, open tasks: </span>
                {count}
              </span>
            )}
          </NavLink>
          {subprojects > 0 && (
            <button
              type="button"
              className="icon-button absolute top-0.5 right-8 size-7 max-md:top-1/2 max-md:right-11 max-md:-translate-y-1/2"
              aria-expanded={!collapsed}
              aria-label={`${collapsed ? "Show" : "Hide"} sub-projects of ${project.name}`}
              onClick={() => toggleCollapsed(`project:${project.id}`)}
            >
              <LuChevronDown
                aria-hidden
                size={16}
                className={`transition-transform ${collapsed ? "-rotate-90" : ""}`}
              />
            </button>
          )}
          <div className="absolute top-0.5 right-0.5 max-md:top-1/2 max-md:right-2 max-md:-translate-y-1/2">
            <Menu
              label={`Options for ${project.name}`}
              className="md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100 md:aria-expanded:opacity-100"
              items={[
                {
                  label: "Rename",
                  icon: LuPencil,
                  onSelect: () => {
                    setName(project.name);
                    setRenaming(true);
                  },
                },
                {
                  label: "Add Sub-Project",
                  icon: LuFolderPlus,
                  onSelect: () => {
                    toggleCollapsed(`project:${project.id}`, false);
                    setAdding(true);
                  },
                },
                { label: "Colour", icon: LuPalette, onSelect: () => setDialog("color") },
                { label: "Move To", icon: LuFolderInput, onSelect: () => setDialog("move") },
                ...(accounts.length > 0 && !project.parentId
                  ? [
                      {
                        label: "Move to Account",
                        icon: LuCloud,
                        onSelect: () => setDialog("account"),
                      },
                    ]
                  : []),
                {
                  label: "Defaults",
                  icon: LuSlidersHorizontal,
                  onSelect: () => setDialog("defaults"),
                },
                {
                  label: "Delete",
                  icon: LuTrash2,
                  danger: true,
                  onSelect: () => setDialog("delete"),
                },
              ].filter(
                ({ label }) =>
                  !nativeList ||
                  !["Add Sub-Project", "Move To", "Move to Account", "Delete"].includes(label)
              )}
            />
          </div>
        </div>
      )}
      {adding && (
        <AddProject parentId={project.id} depth={depth + 1} onDone={() => setAdding(false)} />
      )}
      <ColorDialog
        open={dialog === "color"}
        title={`Colour for ${project.name}`}
        value={project.color}
        onPick={(color) => run(() => workspace.updateProject(project.id, { color }))}
        onClose={() => setDialog(null)}
      />
      <MoveDialog open={dialog === "move"} project={project} onClose={() => setDialog(null)} />
      <AccountDialog
        open={dialog === "account"}
        project={project}
        onClose={() => setDialog(null)}
      />
      <ProjectDefaultsDialog
        open={dialog === "defaults"}
        project={project}
        onClose={() => setDialog(null)}
      />
      <ConfirmDialog
        open={dialog === "delete"}
        title="Delete project?"
        confirm="Delete"
        onConfirm={remove}
        onCancel={() => setDialog(null)}
      >
        <p>
          <strong className="text-fg">{project.name}</strong>
          {subprojects > 0
            ? ", its sub-projects, and all of their tasks will be deleted."
            : " and all of its tasks will be deleted."}
        </p>
      </ConfirmDialog>
    </li>
  );
}
