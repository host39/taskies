import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { subprojects } from "@taskies/wasm";
import { useDragging } from "@web/components/Drag/useDragging";
import { FilterItem } from "@web/components/Filters/FilterItem";
import { AddLabel } from "@web/components/Labels/AddLabel";
import { LabelItem } from "@web/components/Labels/LabelItem";
import { Logo } from "@web/components/Logo/Logo";
import { collapsedIds, toggleCollapsed, useCollapsed } from "@web/components/Shell/collapsed";
import { useUi } from "@web/components/Shell/ui";
import { AccountHeading } from "@web/components/Sidebar/AccountHeading";
import { AddProject } from "@web/components/Sidebar/AddProject";
import { DrawerHeading } from "@web/components/Sidebar/DrawerHeading";
import { NavItem } from "@web/components/Sidebar/NavItem";
import { ProjectItem } from "@web/components/Sidebar/ProjectItem";
import path from "@web/routes/path";
import { useSyncState } from "@web/sync/hooks";
import { projectAccounts } from "@web/sync/outbox";
import { dragId } from "@web/views/drag";
import { filterCount, orderedFilters, runOptions } from "@web/views/filters";
import { labelCounts } from "@web/views/labels";
import { projectRows } from "@web/views/projects";
import { counts } from "@web/views/select";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useMemo, useState } from "react";
import {
  LuCalendar,
  LuCalendarDays,
  LuCalendarOff,
  LuCalendarRange,
  LuChevronDown,
  LuCircleCheckBig,
  LuFolder,
  LuInbox,
  LuKeyboard,
  LuListFilter,
  LuListTodo,
  LuSettings,
  LuTag,
  LuTimer,
} from "react-icons/lu";

const NONE: ReadonlySet<string> = new Set();

/** The key that keeps "More" open (`collapsed.ts` stores it). */
const MORE = "sidebar:more";

/**
 * Inbox, Today, Upcoming and "More" built-in views, the projects as a tree, the saved filters
 * (favourites first), and the labels, with counts.
 */
export function Sidebar() {
  const workspace = useWorkspace();
  const { projects, sections, labels, tasks, filters, timeEntries } = useWorkspaceState();
  const { today, editFilter, showHelp } = useUi();
  const keys = useCollapsed();
  const dragging = useDragging();
  const [adding, setAdding] = useState<"project" | "label" | null>(null);
  const inbox = workspace.inbox();
  const count = useMemo(() => counts(tasks, today, inbox.id), [tasks, today, inbox.id]);
  const perLabel = useMemo(() => labelCounts(tasks), [tasks]);
  const sortedFilters = useMemo(() => orderedFilters(filters), [filters]);
  const perFilter = useMemo(() => {
    const data = { projects, sections, labels, tasks, timeEntries };
    const options = runOptions(today);
    return new Map(filters.map((filter) => [filter.id, filterCount(filter.query, data, options)]));
  }, [filters, projects, sections, labels, tasks, timeEntries, today]);
  const more = keys.has(MORE);
  const draggedProject = dragging?.type === "project" ? dragging.id : null;
  const { accounts, status } = useSyncState();
  const owner = useMemo(() => projectAccounts(projects), [projects]);
  const known = useMemo(() => new Set(accounts.map((account) => account.id)), [accounts]);
  const hasLocalTasks = tasks.some((task) => {
    const account = owner.get(task.projectId);
    return task.projectId !== inbox.id && (!account || !known.has(account));
  });
  const groups = useMemo(() => {
    const hidden = draggedProject ? new Set(subprojects(projects, draggedProject)) : NONE;
    const collapsed = collapsedIds(keys, "project");
    // Projects grouped by account: local ones first, then each account in its order.
    const own = (id: string | null) =>
      projects.filter((project) => {
        const account = owner.get(project.id) ?? null;
        return id === null ? account === null || !known.has(account) : account === id;
      });
    return [
      { account: null, rows: projectRows(own(null), collapsed, hidden) },
      ...accounts.map((account) => ({
        account,
        rows: projectRows(own(account.id), collapsed, hidden),
      })),
    ];
  }, [projects, keys, draggedProject, accounts, owner, known]);
  const sources = groups.map((group) => {
    const id = group.account ? `account-${group.account.id}` : "local";
    const collapseKey = `sidebar:source:${id}`;
    const labelled = group.account !== null || (hasLocalTasks && group.rows.length > 0);
    return {
      ...group,
      id: `sidebar-source-${id}`,
      collapseKey,
      labelled,
      collapsed: labelled && keys.has(collapseKey),
    };
  });
  const rows = sources.flatMap((group) => group.rows);
  const visible = sources.flatMap((group) => (group.collapsed ? [] : group.rows));

  return (
    <nav
      aria-label="Main"
      className="flex h-full flex-col gap-3 overflow-y-auto px-3 pt-[calc(0.75rem+var(--safe-top))] pb-[calc(1rem+var(--safe-bottom))] md:gap-4"
    >
      <div className="flex items-center gap-2 px-2 pt-1 pb-2 max-md:hidden">
        <Logo size={24} />
        <span className="text-[0.9375rem] font-bold tracking-tight">Taskies</span>
      </div>
      <ul className="drawer-card space-y-0.5">
        <NavItem
          to={path.inbox}
          label="Inbox"
          count={count.inbox}
          drop={{ type: "project", id: inbox.id, label: "Inbox", inbox: true }}
        >
          <LuInbox aria-hidden size={18} className="text-[#1c7ed6] dark:text-[#6fa2f0]" />
        </NavItem>
        <NavItem to={path.today} label="Today" count={count.today}>
          <LuCalendarDays aria-hidden size={18} className="text-today" />
        </NavItem>
        <NavItem to={path.upcoming} label="Upcoming" count={count.upcoming}>
          <LuCalendarRange aria-hidden size={18} className="text-[#692fc2] dark:text-[#b28cf0]" />
        </NavItem>
        <NavItem to={path.calendar} label="Calendar" count={0}>
          <LuCalendar aria-hidden size={18} className="text-[#d56e00] dark:text-[#f5a83d]" />
        </NavItem>
        <li>
          <button
            type="button"
            className="nav-item w-full text-muted"
            aria-expanded={more}
            aria-controls="sidebar-more"
            onClick={() => toggleCollapsed(MORE)}
          >
            <span aria-hidden className="inline-flex size-[18px] items-center justify-center">
              <LuChevronDown
                size={16}
                className={`transition-transform ${more ? "" : "-rotate-90"}`}
              />
            </span>
            <span className="flex-1 text-left">More</span>
          </button>
        </li>
        {more && (
          <li>
            <ul id="sidebar-more" aria-label="More views" className="space-y-0.5">
              <NavItem to={path.completed} label="Completed" count={0}>
                <LuCircleCheckBig aria-hidden size={18} className="text-muted" />
              </NavItem>
              <NavItem to={path.all} label="All tasks" count={0}>
                <LuListTodo aria-hidden size={18} className="text-muted" />
              </NavItem>
              <NavItem to={path.noDate} label="No due date" count={0}>
                <LuCalendarOff aria-hidden size={18} className="text-muted" />
              </NavItem>
              <NavItem to={path.time} label="Time" count={0}>
                <LuTimer aria-hidden size={18} className="text-muted" />
              </NavItem>
            </ul>
          </li>
        )}
      </ul>
      <section aria-labelledby="projects-heading" className="drawer-card">
        <DrawerHeading
          id="projects-heading"
          title="Projects"
          Icon={LuFolder}
          collapseKey="sidebar:projects"
          collapsed={keys.has("sidebar:projects")}
          controls="sidebar-projects-list"
          addLabel="Add project"
          onAdd={() => setAdding("project")}
        />
        <SortableContext
          id="sidebar-projects"
          items={visible.map((row) => dragId("project", row.project.id))}
          strategy={verticalListSortingStrategy}
        >
          <ul
            id="sidebar-projects-list"
            hidden={keys.has("sidebar:projects")}
            className="space-y-0.5"
          >
            {sources.map((source) => (
              <li key={source.id}>
                {source.account ? (
                  <AccountHeading
                    account={source.account}
                    status={status[source.account.id]}
                    collapsed={source.collapsed}
                    controls={source.id}
                    onToggle={() => toggleCollapsed(source.collapseKey)}
                  />
                ) : source.labelled ? (
                  <button
                    type="button"
                    className="source-toggle mt-2 w-full"
                    aria-expanded={!source.collapsed}
                    aria-controls={source.id}
                    onClick={() => toggleCollapsed(source.collapseKey)}
                  >
                    <LuChevronDown aria-hidden size={14} />
                    Local
                  </button>
                ) : null}
                <ul id={source.id} hidden={source.collapsed} className="space-y-0.5">
                  {source.account && source.rows.length === 0 && (
                    <li className="px-2 py-1 text-sm text-faint">No projects in this account.</li>
                  )}
                  {!source.collapsed &&
                    source.rows.map((row) => (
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
              </li>
            ))}
          </ul>
        </SortableContext>
        {adding === "project" && <AddProject onDone={() => setAdding(null)} />}
        {adding !== "project" && rows.length === 0 && (
          <p className="px-2 py-1 text-sm text-faint max-md:px-5 max-md:pb-4 max-md:text-base">
            No projects yet.
          </p>
        )}
      </section>
      <section aria-labelledby="filters-heading" className="drawer-card">
        <DrawerHeading
          id="filters-heading"
          title="Filters"
          Icon={LuListFilter}
          collapseKey="sidebar:filters"
          collapsed={keys.has("sidebar:filters")}
          controls="sidebar-filters-list"
          addLabel="Add filter"
          onAdd={() => editFilter()}
        />
        <SortableContext
          id="sidebar-filters"
          items={sortedFilters.map((filter) => dragId("filter", filter.id))}
          strategy={verticalListSortingStrategy}
        >
          <ul
            id="sidebar-filters-list"
            hidden={keys.has("sidebar:filters")}
            className="space-y-0.5"
          >
            {sortedFilters.map((filter) => (
              <FilterItem key={filter.id} filter={filter} count={perFilter.get(filter.id) ?? 0} />
            ))}
          </ul>
        </SortableContext>
        {filters.length === 0 && (
          <p className="px-2 py-1 text-sm text-faint max-md:px-5 max-md:pb-4 max-md:text-base">
            No filters yet.
          </p>
        )}
      </section>
      <section aria-labelledby="labels-heading" className="drawer-card">
        <DrawerHeading
          id="labels-heading"
          title="Labels"
          Icon={LuTag}
          collapseKey="sidebar:labels"
          collapsed={keys.has("sidebar:labels")}
          controls="sidebar-labels-list"
          addLabel="Add label"
          onAdd={() => setAdding("label")}
        />
        <ul id="sidebar-labels-list" hidden={keys.has("sidebar:labels")} className="space-y-0.5">
          {labels.map((label) => (
            <LabelItem key={label.id} label={label} count={perLabel.get(label.id) ?? 0} />
          ))}
        </ul>
        {adding === "label" && <AddLabel onDone={() => setAdding(null)} />}
        {adding !== "label" && labels.length === 0 && (
          <p className="px-2 py-1 text-sm text-faint max-md:px-5 max-md:pb-4 max-md:text-base">
            No labels yet.
          </p>
        )}
      </section>
      <div className="drawer-card mt-auto flex items-center gap-1">
        <ul className="flex-1">
          <NavItem to={path.settings} label="Settings" count={0}>
            <LuSettings aria-hidden size={18} className="text-muted" />
          </NavItem>
        </ul>
        <button
          type="button"
          className="icon-button ml-auto [@media(hover:none)]:hidden"
          aria-label="Keyboard Shortcuts"
          title="Keyboard Shortcuts (?)"
          onClick={showHelp}
        >
          <LuKeyboard aria-hidden size={18} />
        </button>
      </div>
    </nav>
  );
}
