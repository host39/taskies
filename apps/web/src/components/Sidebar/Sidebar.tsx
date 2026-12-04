import { useUi } from "@web/components/Shell/ui";
import { AddProject } from "@web/components/Sidebar/AddProject";
import { NavItem } from "@web/components/Sidebar/NavItem";
import { ProjectItem } from "@web/components/Sidebar/ProjectItem";
import path from "@web/routes/path";
import { counts } from "@web/views/select";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useMemo, useState } from "react";
import { LuCalendarDays, LuCalendarRange, LuInbox, LuPlus } from "react-icons/lu";

/** Inbox, Today, Upcoming, and the projects, with open-task counts. */
export function Sidebar() {
  const workspace = useWorkspace();
  const { projects, tasks } = useWorkspaceState();
  const { today } = useUi();
  const [adding, setAdding] = useState(false);
  const inbox = workspace.inbox();
  const count = useMemo(() => counts(tasks, today, inbox.id), [tasks, today, inbox.id]);
  const own = projects.filter((project) => !project.inbox);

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
        <NavItem to={path.inbox} label="Inbox" count={count.inbox}>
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
          <h2
            id="projects-heading"
            className="text-xs font-bold uppercase tracking-wide text-muted"
          >
            Projects
          </h2>
          <button
            type="button"
            className="icon-button size-7"
            aria-label="Add project"
            onClick={() => setAdding(true)}
          >
            <LuPlus aria-hidden size={16} />
          </button>
        </div>
        <ul className="space-y-0.5">
          {own.map((project) => (
            <ProjectItem
              key={project.id}
              project={project}
              count={count.projects.get(project.id) ?? 0}
            />
          ))}
        </ul>
        {adding && <AddProject onDone={() => setAdding(false)} />}
        {!adding && own.length === 0 && (
          <p className="px-2 py-1 text-sm text-faint">No projects yet.</p>
        )}
      </section>
    </nav>
  );
}
