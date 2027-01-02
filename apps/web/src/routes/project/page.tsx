import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import type { Filter, Project, Task, ViewOptions } from "@taskies/wasm";
import { useDragging } from "@web/components/Drag/useDragging";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { AddTask } from "@web/components/QuickAdd/AddTask";
import { AddSection } from "@web/components/Section/AddSection";
import { EmptyDrop } from "@web/components/Section/EmptyDrop";
import { SectionHeader } from "@web/components/Section/SectionHeader";
import { useCollapsed } from "@web/components/Shell/collapsed";
import { useUi } from "@web/components/Shell/ui";
import { ProjectMenu } from "@web/components/Sidebar/ProjectMenu";
import { TaskRows, treeRows, useTaskSorting } from "@web/components/TaskList/TaskList";
import { DensityContext } from "@web/components/TaskRow/density";
import { EmptyState } from "@web/components/View/EmptyState";
import { FilterBar } from "@web/components/View/FilterBar";
import { setShowLater, useShowLater } from "@web/components/View/later";
import { NotFound } from "@web/components/View/NotFound";
import { TaskViews } from "@web/components/View/TaskViews";
import { LAYOUTS, useLayoutView } from "@web/components/View/useLayoutView";
import { useScope } from "@web/components/View/useScope";
import { useViewOptions } from "@web/components/View/useViewOptions";
import { ViewHeader } from "@web/components/View/ViewHeader";
import { ViewOptionsMenu } from "@web/components/View/ViewOptionsMenu";
import { ViewSwitch } from "@web/components/View/ViewSwitch";
import path from "@web/routes/path";
import { colorHex } from "@web/views/colors";
import { dragId } from "@web/views/drag";
import { groupBySection } from "@web/views/sections";
import { inProject, openCount } from "@web/views/select";
import { hideLater } from "@web/views/start";
import type { Row } from "@web/views/tree";
import { useWorkspaceValue } from "@web/workspace/hooks";
import { useMemo } from "react";
import { Navigate, useParams } from "react-router-dom";

/** The shared sortable list of every task row on a project page, across its sections. */
const TASKS = "project-tasks";
const SECTIONS = "project-sections";
const ALL: Filter[] = [{ kind: "all" }];

export default function ProjectPage() {
  const { id = "" } = useParams();
  return <ProjectView key={id} id={id} />;
}

function ProjectView({ id }: { id: string }) {
  const projects = useWorkspaceValue((state) => state.projects);
  const tasks = useWorkspaceValue((state) => state.tasks);
  const { today } = useUi();
  const view = `project:${id}`;
  const settings = useViewOptions(view);
  const { options } = settings;
  const [layout, setLayout] = useLayoutView(view, settings);
  const [scope, setScope] = useScope(settings);
  const later = useShowLater(view);
  const project = projects.find((item) => item.id === id);
  const listed = useMemo(
    () => hideLater(inProject(tasks, id, options.showCompleted), today, later),
    [tasks, id, options.showCompleted, today, later]
  );

  if (project?.inbox) return <Navigate to={path.inbox} replace />;
  if (!project) {
    return <NotFound what="Project" />;
  }

  return (
    <DensityContext.Provider value={options.compact}>
      <PageTitle page={project.name} />
      <ViewHeader
        title={project.name}
        color={colorHex(project.color)}
        aside={openCount(tasks, project.id)}
        actions={
          <>
            <ViewSwitch views={LAYOUTS} value={layout} onChange={setLayout} />
            <ViewOptionsMenu
              settings={settings}
              natural="Manual"
              later={{ show: later, onChange: (show) => setShowLater(view, show) }}
              view={view}
            />
            <ProjectMenu project={project} className="square-button" />
          </>
        }
      />
      <FilterBar scope={scope} onChange={setScope} fields={["label", "priority"]} />
      <TaskViews
        view={view}
        layout={layout}
        settings={settings}
        scope={scope}
        filters={ALL}
        tasks={listed}
        label={project.name}
        projectId={project.id}
        defaults={{ projectId: project.id }}
        empty={
          <EmptyState title="No tasks here yet">
            Add the first one to get this project moving.
          </EmptyState>
        }
      >
        {(rows) => <Groups project={project} listed={rows} options={options} />}
      </TaskViews>
    </DensityContext.Provider>
  );
}

/** The project's tasks: those without a section first, then each section with its own list. */
function Groups({
  project,
  listed,
  options,
}: {
  project: Project;
  listed: Task[];
  options: ViewOptions;
}) {
  const sections = useWorkspaceValue((state) => state.sections);
  const tasks = useWorkspaceValue((state) => state.tasks);
  const keys = useCollapsed();
  const dragging = useDragging();
  const draggedId = dragging?.type === "task" ? dragging.id : null;
  const movingSection = dragging?.type === "section";

  const own = useMemo(
    () => sections.filter((section) => section.projectId === project.id),
    [sections, project.id]
  );
  const groups = useMemo(() => {
    return groupBySection(listed, own).map((group) => ({
      ...group,
      collapsed: group.section !== null && keys.has(`section:${group.section.id}`),
      rows: options.flat
        ? group.tasks.map((task): Row => ({ task, depth: 0, children: 0 }))
        : treeRows(group.tasks, tasks, keys, draggedId),
    }));
  }, [tasks, listed, options.flat, own, keys, draggedId]);

  const shown = movingSection ? [] : groups.filter((group) => !group.collapsed);
  const { items, strategy, large } = useTaskSorting(shown.map((group) => group.rows));
  const sectionIds = own.map((section) => dragId("section", section.id));
  const empty = groups.every((group) => group.tasks.length === 0);
  const [loose, ...named] = groups;

  return (
    <>
      {loose && !movingSection && (
        <div>
          <SortableContext id={TASKS} items={items} strategy={strategy}>
            <TaskRows rows={loose.rows} label={project.name} sortable large={large} />
          </SortableContext>
          {draggedId && loose.rows.length === 0 && own.length > 0 && (
            <EmptyDrop projectId={project.id} sectionId={null} label="No Section" />
          )}
          {(loose.rows.length > 0 || own.length === 0) && (
            <AddTask defaults={{ projectId: project.id }} />
          )}
        </div>
      )}
      {empty && own.length === 0 && (
        <EmptyState title="No tasks here yet">
          Add the first one to get this project moving.
        </EmptyState>
      )}
      {named.map((group, index) => {
        const section = group.section;
        if (!section) return null;
        const listId = `section-list-${section.id}`;
        const headingId = `section-heading-${section.id}`;
        const open = group.tasks.filter((task) => task.completedAt === null).length;
        return (
          <section key={section.id} aria-labelledby={headingId}>
            {!movingSection && (
              <AddSection
                projectId={project.id}
                before={named[index - 1]?.section ?? undefined}
                after={section}
                subtle
              />
            )}
            <SortableContext
              id={SECTIONS}
              items={sectionIds}
              strategy={verticalListSortingStrategy}
            >
              <SectionHeader
                section={section}
                count={open}
                collapsed={group.collapsed}
                listId={listId}
                headingId={headingId}
              />
            </SortableContext>
            {!group.collapsed && !movingSection && (
              <div id={listId}>
                <SortableContext id={TASKS} items={items} strategy={strategy}>
                  <TaskRows rows={group.rows} label={section.name} sortable large={large} />
                </SortableContext>
                {draggedId && group.rows.length === 0 && (
                  <EmptyDrop projectId={project.id} sectionId={section.id} label={section.name} />
                )}
                <AddTask defaults={{ projectId: project.id, sectionId: section.id }} />
              </div>
            )}
          </section>
        );
      })}
      {!movingSection && <AddSection projectId={project.id} />}
    </>
  );
}
