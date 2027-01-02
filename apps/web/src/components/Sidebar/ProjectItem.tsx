import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { Project } from "@taskies/wasm";
import { fieldLimits } from "@taskies/wasm";
import { useDragging } from "@web/components/Drag/useDragging";
import { useRename } from "@web/components/Rename/useRename";
import { toggleCollapsed } from "@web/components/Shell/collapsed";
import { useUi } from "@web/components/Shell/ui";
import { AddProject } from "@web/components/Sidebar/AddProject";
import { ProjectMenu } from "@web/components/Sidebar/ProjectMenu";
import { projectPath } from "@web/routes/path";
import { useProjectShare } from "@web/sync/hooks";
import { isJoined, personLabel } from "@web/sync/shares";
import { colorHex } from "@web/views/colors";
import { dragId } from "@web/views/drag";
import { maxInputCodeUnits } from "@web/views/fields";
import { useWorkspace } from "@web/workspace/hooks";
import { type CSSProperties, useState } from "react";
import { LuChevronDown, LuEye, LuGripVertical, LuUsers } from "react-icons/lu";
import { NavLink } from "react-router-dom";

type ProjectItemProps = {
  project: Project;
  count: number;
  depth: number;
  /** How many sub-projects it has; a chevron collapses them. */
  subprojects: number;
  collapsed: boolean;
};

/** Indentation per sub-project level, in pixels. */
const INDENT = 16;

/** A project in the sidebar: drag to reorder, drop a task on it to move the task there. */
export function ProjectItem({ project, count, depth, subprojects, collapsed }: ProjectItemProps) {
  const workspace = useWorkspace();
  const { run } = useUi();
  const dragging = useDragging();
  const rename = useRename(project.name, (name) =>
    run(() => workspace.renameProject(project.id, name))
  );
  const [adding, setAdding] = useState(false);
  const share = useProjectShare(project.id);
  const role = share?.role;
  const joined = isJoined(role);
  const owner = joined ? personLabel(share?.ownerName, share?.ownerUsername) : "";
  const sortable = useSortable({
    disabled: { draggable: joined },
    id: dragId("project", project.id),
    data: { type: "project", id: project.id, label: project.name },
  });
  const target = sortable.isOver && dragging?.type === "task";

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
      {rename.editing ? (
        <form onSubmit={rename.submit} className="px-1" style={{ paddingLeft: 4 + depth * INDENT }}>
          <input
            // biome-ignore lint/a11y/noAutofocus: the field appears because the user chose Rename
            autoFocus
            aria-label="Project name"
            className="text-field py-1.5"
            maxLength={maxInputCodeUnits(fieldLimits().title)}
            {...rename.input}
          />
        </form>
      ) : (
        <div className="group relative" {...sortable.listeners}>
          {!joined && (
            <button
              ref={sortable.setActivatorNodeRef}
              type="button"
              className="drag-handle absolute top-1.5 -left-3 w-3"
              {...sortable.attributes}
              aria-label={`Move project ${project.name}`}
            >
              <LuGripVertical aria-hidden size={14} />
            </button>
          )}
          <NavLink
            to={projectPath(project.id)}
            style={indent}
            className={({ isActive }) =>
              `nav-item project-indent ${subprojects ? "max-md:pr-22" : "max-md:pr-12"} ${target ? "bg-active ring-2 ring-accent ring-inset" : isActive ? "bg-active font-semibold text-accent-text" : "text-fg"}`
            }
          >
            <span
              aria-hidden
              className="color-square mx-1"
              style={{ background: colorHex(project.color) }}
            />
            <span
              className={`flex-1 truncate ${subprojects ? "md:pr-6" : ""}`}
              title={owner || undefined}
            >
              {project.name}
              {owner && <span className="ml-1.5 text-xs font-normal text-muted">· {owner}</span>}
            </span>
            {role && <SharedMark viewOnly={role === "viewer"} />}
            {count > 0 && (
              <span className="nav-count md:group-focus-within:opacity-0 md:group-hover:opacity-0">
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
            <ProjectMenu
              project={project}
              className="md:opacity-0 md:group-focus-within:opacity-100 md:group-hover:opacity-100 md:focus-visible:opacity-100 md:aria-expanded:opacity-100"
              onRename={rename.start}
              onAddSubproject={() => {
                toggleCollapsed(`project:${project.id}`, false);
                setAdding(true);
              }}
            />
          </div>
        </div>
      )}
      {adding && (
        <AddProject parentId={project.id} depth={depth + 1} onDone={() => setAdding(false)} />
      )}
    </li>
  );
}

/** Says that others are in the list, or that the user can only view it. */
function SharedMark({ viewOnly }: { viewOnly: boolean }) {
  const Icon = viewOnly ? LuEye : LuUsers;
  const text = viewOnly ? "Shared, view only" : "Shared";
  return (
    <span className="shrink-0 text-faint" title={text}>
      <span className="sr-only">, {text}</span>
      <Icon aria-hidden size={13} />
    </span>
  );
}
