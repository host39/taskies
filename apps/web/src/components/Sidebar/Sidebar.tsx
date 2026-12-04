import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { subprojects } from "@taskies/wasm";
import { useDragging } from "@web/components/Drag/useDragging";
import { AddLabel } from "@web/components/Labels/AddLabel";
import { LabelItem } from "@web/components/Labels/LabelItem";
import { collapsedIds, useCollapsed } from "@web/components/Shell/collapsed";
import { useUi } from "@web/components/Shell/ui";
import { AddProject } from "@web/components/Sidebar/AddProject";
import { NavItem } from "@web/components/Sidebar/NavItem";
import { ProjectItem } from "@web/components/Sidebar/ProjectItem";
import path from "@web/routes/path";
import { dragId } from "@web/views/drag";
import { labelCounts } from "@web/views/labels";
import { projectRows } from "@web/views/projects";
import { counts } from "@web/views/select";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useMemo, useState } from "react";
import { LuCalendarDays, LuCalendarRange, LuInbox, LuPlus } from "react-icons/lu";

const NONE: ReadonlySet<string> = new Set();

/** Inbox, Today, Upcoming, the projects as a tree, and the labels, with open-task counts. */
export function Sidebar() {
  const workspace = useWorkspace();
  const { projects, labels, tasks } = useWorkspaceState();
  const { today } = useUi();
  const keys = useCollapsed();
  const dragging = useDragging();
  const [adding, setAdding] = useState<"project" | "label" | null>(null);
  const inbox = workspace.inbox();
  const count = useMemo(() => counts(tasks, today, inbox.id), [tasks, today, inbox.id]);
  const perLabel = useMemo(() => labelCounts(tasks), [tasks]);
  const draggedProject = dragging?.type === "project" ? dragging.id : null;
  const rows = useMemo(() => {
    const hidden = draggedProject ? new Set(subprojects(projects, draggedProject)) : NONE;
    return projectRows(projects, collapsedIds(keys, "project"), hidden);
  }, [projects, keys, draggedProject]);

  return (
    <nav aria-label="Main" className="flex h-full flex-col gap-4 overflow-y-auto px-3 pt-3 pb-6">
      <div className="flex items-center gap-2 px-2 pt-1 pb-2">
        <span
          aria-hidden
          className="inline-flex size-6 items-center justify-center rounded-md bg-accent text-xs font-black text-accent-fg"
        >
          T
        </span>
        <span className="text-[15px] font-bold tracking-tight">Taskies</span>
      </div>
      <ul className="space-y-0.5">
        <NavItem
          to={path.inbox}
          label="Inbox"
          count={count.inbox}
          drop={{ type: "project", id: inbox.id, label: "Inbox", inbox: true }}
        >
          <LuInbox aria-hidden size={18} className="text-[#246fe0] dark:text-[#6fa2f0]" />
        </NavItem>
        <NavItem to={path.today} label="Today" count={count.today}>
          <LuCalendarDays aria-hidden size={18} className="text-today" />
        </NavItem>
        <NavItem to={path.upcoming} label="Upcoming" count={count.upcoming}>
          <LuCalendarRange aria-hidden size={18} className="text-[#692fc2] dark:text-[#b28cf0]" />
        </NavItem>
      </ul>
      <section aria-labelledby="projects-heading">
        <div className="flex items-center justify-between px-2 pb-1">
          <h2 id="projects-heading" className="sidebar-heading">
            Projects
          </h2>
          <button
            type="button"
            className="icon-button size-7"
            aria-label="Add project"
            onClick={() => setAdding("project")}
          >
            <LuPlus aria-hidden size={16} />
          </button>
        </div>
        <SortableContext
          id="sidebar-projects"
          items={rows.map((row) => dragId("project", row.project.id))}
          strategy={verticalListSortingStrategy}
        >
          <ul className="space-y-0.5">
            {rows.map((row) => (
              <ProjectItem
                key={row.project.id}
                project={row.project}
                depth={row.depth}
                subprojects={row.children}
                collapsed={keys.has(`project:${row.project.id}`)}
                count={count.projects.get(row.project.id) ?? 0}
              />
            ))}
          </ul>
        </SortableContext>
        {adding === "project" && <AddProject onDone={() => setAdding(null)} />}
        {adding !== "project" && rows.length === 0 && (
          <p className="px-2 py-1 text-sm text-faint">No projects yet.</p>
        )}
      </section>
      <section aria-labelledby="labels-heading">
        <div className="flex items-center justify-between px-2 pb-1">
          <h2 id="labels-heading" className="sidebar-heading">
            Labels
          </h2>
          <button
            type="button"
            className="icon-button size-7"
            aria-label="Add label"
            onClick={() => setAdding("label")}
          >
            <LuPlus aria-hidden size={16} />
          </button>
        </div>
        <ul className="space-y-0.5">
          {labels.map((label) => (
            <LabelItem key={label.id} label={label} count={perLabel.get(label.id) ?? 0} />
          ))}
        </ul>
        {adding === "label" && <AddLabel onDone={() => setAdding(null)} />}
        {adding !== "label" && labels.length === 0 && (
          <p className="px-2 py-1 text-sm text-faint">No labels yet.</p>
        )}
      </section>
    </nav>
  );
}
