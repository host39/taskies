import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { subprojects } from "@taskies/wasm";
import { useDragging } from "@web/components/Drag/useDragging";
import { Logo } from "@web/components/Logo/Logo";
import { Invitations } from "@web/components/Sharing/Invitations";
import { collapsedIds, toggleCollapsed, useCollapsed } from "@web/components/Shell/collapsed";
import { useUi } from "@web/components/Shell/ui";
import { AccountHeading } from "@web/components/Sidebar/AccountHeading";
import { AddProject } from "@web/components/Sidebar/AddProject";
import { NavItem } from "@web/components/Sidebar/NavItem";
import { ProjectItem } from "@web/components/Sidebar/ProjectItem";
import { SidebarFooter } from "@web/components/Sidebar/SidebarFooter";
import { TimerPill } from "@web/components/Time/TimerPill";
import path, { filterPath } from "@web/routes/path";
import { isMac, keyText } from "@web/shortcuts";
import { useSyncState } from "@web/sync/hooks";
import { projectAccounts } from "@web/sync/outbox";
import { colorHex } from "@web/views/colors";
import { dragId } from "@web/views/drag";
import { filterCounts, orderedFilters } from "@web/views/filters";
import { projectRows } from "@web/views/projects";
import { counts } from "@web/views/select";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useMemo, useState } from "react";
import {
  LuCalendar,
  LuCalendarCheck,
  LuChevronDown,
  LuInbox,
  LuListFilter,
  LuPanelLeft,
  LuPlus,
  LuSearch,
} from "react-icons/lu";

const NONE: ReadonlySet<string> = new Set();

/**
 * Search and quick add, the main lists, favourite filters, the projects as a tree (grouped by
 * account once there are several), the running timer, and the sync status with the app's menu.
 */
export function Sidebar({
  onHide,
  onCloseDrawer,
}: {
  onHide: () => void;
  onCloseDrawer: () => void;
}) {
  const workspace = useWorkspace();
  const state = useWorkspaceState();
  const { projects, tasks, filters } = state;
  const { today, quickAdd, openSearch } = useUi();
  const keys = useCollapsed();
  const dragging = useDragging();
  const [adding, setAdding] = useState(false);
  const inbox = workspace.inbox();
  const count = useMemo(() => counts(tasks, today, inbox.id), [tasks, today, inbox.id]);
  const favorites = useMemo(
    () => orderedFilters(filters).filter((filter) => filter.favorite),
    [filters]
  );
  const perFilter = useMemo(() => filterCounts(favorites, state, today), [favorites, state, today]);
  const draggedProject = dragging?.type === "project" ? dragging.id : null;
  const { accounts, status } = useSyncState();
  const owner = useMemo(() => projectAccounts(projects), [projects]);
  const known = useMemo(() => new Set(accounts.map((account) => account.id)), [accounts]);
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
  // One source needs no heading: its status is in the footer.
  const several = groups.filter((group) => group.account || group.rows.length > 0).length > 1;
  const sources = groups.map((group) => {
    const id = group.account ? `account-${group.account.id}` : "local";
    const collapseKey = `sidebar:source:${id}`;
    const labelled = several && (group.account !== null || group.rows.length > 0);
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
    <nav aria-label="Main" className="sidebar-nav">
      <div className="flex items-center gap-2.5 px-2 pb-3">
        <Logo size={28} />
        <span className="flex-1 text-lg font-bold tracking-tight">Taskies</span>
        <button
          type="button"
          className="icon-button max-md:hidden"
          aria-label="Hide Sidebar"
          title={`Hide Sidebar (${keyText("Ctrl+\\", isMac())})`}
          onClick={onHide}
        >
          <LuPanelLeft aria-hidden size={17} />
        </button>
      </div>
      <div className="mb-2.5 flex gap-1.5 max-md:hidden">
        <button
          type="button"
          className="outline-button flex-1 justify-between text-muted"
          onClick={() => openSearch()}
        >
          <span className="flex items-center gap-2">
            <LuSearch aria-hidden size={15} />
            Search
          </span>
          <kbd className="kbd">{keyText("Ctrl+K", isMac())}</kbd>
        </button>
        <button
          type="button"
          className="solid-button w-8 justify-center px-0"
          aria-label="Quick Add"
          title="Quick Add (Q)"
          onClick={() => quickAdd()}
        >
          <LuPlus aria-hidden size={17} strokeWidth={2.4} />
        </button>
      </div>
      <ul className="space-y-0.5">
        <NavItem
          to={path.inbox}
          label="Inbox"
          count={count.inbox}
          drop={{ type: "project", id: inbox.id, label: "Inbox", inbox: true }}
        >
          <LuInbox aria-hidden size={17} />
        </NavItem>
        <NavItem to={path.today} label="Today" count={count.today}>
          <LuCalendarCheck aria-hidden size={17} />
        </NavItem>
        <NavItem to={path.upcoming} label="Upcoming" count={0}>
          <LuCalendar aria-hidden size={17} />
        </NavItem>
        <NavItem to={path.filters} label="Filters and Labels" count={0}>
          <LuListFilter aria-hidden size={17} />
        </NavItem>
      </ul>
      {favorites.length > 0 && (
        <section aria-labelledby="favourites-heading">
          <h2 id="favourites-heading" className="sidebar-heading">
            Favourites
          </h2>
          <ul className="space-y-0.5">
            {favorites.map((filter) => (
              <NavItem
                key={filter.id}
                to={filterPath(filter.id)}
                label={filter.name}
                count={perFilter.get(filter.id) ?? 0}
              >
                <LuListFilter aria-hidden size={16} style={{ color: colorHex(filter.color) }} />
              </NavItem>
            ))}
          </ul>
        </section>
      )}
      <section aria-labelledby="projects-heading">
        <div className="flex items-center justify-between pr-1">
          <h2 id="projects-heading" className="sidebar-heading">
            Projects
          </h2>
          <button
            type="button"
            className="icon-button mt-2.5 size-6 pointer-coarse:size-11"
            aria-label="Add Project"
            title="Add Project"
            onClick={() => setAdding(true)}
          >
            <LuPlus aria-hidden size={15} />
          </button>
        </div>
        <Invitations />
        <SortableContext
          id="sidebar-projects"
          items={visible.map((row) => dragId("project", row.project.id))}
          strategy={verticalListSortingStrategy}
        >
          <ul className="space-y-0.5">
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
        {adding && <AddProject onDone={() => setAdding(false)} />}
        {!adding && rows.length === 0 && (
          <p className="px-2 py-1 text-sm text-faint">No projects yet.</p>
        )}
      </section>
      <div className="mt-auto flex flex-col gap-2 pt-3">
        <div className="max-md:hidden">
          <TimerPill />
        </div>
        <SidebarFooter onCloseDrawer={onCloseDrawer} />
      </div>
    </nav>
  );
}
