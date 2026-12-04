import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import type { Project } from "@taskies/wasm";
import { useDragging } from "@web/components/Drag/useDragging";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { AddTask } from "@web/components/QuickAdd/AddTask";
import { AddSection } from "@web/components/Section/AddSection";
import { EmptyDrop } from "@web/components/Section/EmptyDrop";
import { SectionHeader } from "@web/components/Section/SectionHeader";
import { useCollapsed } from "@web/components/Shell/collapsed";
import { groupStrategy, rowIds, TaskRows, treeRows } from "@web/components/TaskList/TaskList";
import { EmptyState } from "@web/components/View/EmptyState";
import { ViewHeader } from "@web/components/View/ViewHeader";
import path from "@web/routes/path";
import { colorHex } from "@web/views/colors";
import { dragId } from "@web/views/drag";
import { groupBySection } from "@web/views/sections";
import { inProject } from "@web/views/select";
import { useWorkspaceState } from "@web/workspace/hooks";
import { useMemo, useState } from "react";
import { Link, Navigate, useParams } from "react-router-dom";

/** The shared sortable list of every task row on a project page, across its sections. */
const TASKS = "project-tasks";
const SECTIONS = "project-sections";

export default function ProjectPage() {
  const { id = "" } = useParams();
  return <ProjectView key={id} id={id} />;
}

function ProjectView({ id }: { id: string }) {
  const { projects } = useWorkspaceState();
  const [completed, setCompleted] = useState(false);
  const project = projects.find((item) => item.id === id);

  if (project?.inbox) return <Navigate to={path.inbox} replace />;
  if (!project) {
    return (
      <>
        <PageTitle page="Project Not Found" />
        <EmptyState title="This project does not exist">It may have been deleted.</EmptyState>
        <p className="text-center">
          <Link to={path.inbox} className="text-sm font-semibold text-accent-text hover:underline">
            Go to Inbox
          </Link>
        </p>
      </>
    );
  }

  return (
    <>
      <PageTitle page={project.name} />
      <ViewHeader
        title={project.name}
        color={colorHex(project.color)}
        completed={completed}
        onToggleCompleted={() => setCompleted((value) => !value)}
      />
      <Groups project={project} completed={completed} />
    </>
  );
}

/** The project's tasks: those without a section first, then each section with its own list. */
function Groups({ project, completed }: { project: Project; completed: boolean }) {
  const { sections, tasks } = useWorkspaceState();
  const keys = useCollapsed();
  const dragging = useDragging();
  const draggedId = dragging?.type === "task" ? dragging.id : null;
  const movingSection = dragging?.type === "section";

  const own = useMemo(
    () => sections.filter((section) => section.projectId === project.id),
    [sections, project.id]
  );
  const groups = useMemo(() => {
    const listed = inProject(tasks, project.id, completed);
    return groupBySection(listed, own).map((group) => ({
      ...group,
      collapsed: group.section !== null && keys.has(`section:${group.section.id}`),
      rows: treeRows(group.tasks, tasks, keys, draggedId),
    }));
  }, [tasks, project.id, completed, own, keys, draggedId]);

  const shown = movingSection ? [] : groups.filter((group) => !group.collapsed);
  const ids = shown.flatMap((group) => rowIds(group.rows));
  const strategy = groupStrategy(shown.map((group) => group.rows));
  const sectionIds = own.map((section) => dragId("section", section.id));
  const empty = groups.every((group) => group.tasks.length === 0);
  const [loose, ...named] = groups;

  return (
    <>
      {loose && !movingSection && (
        <div>
          <SortableContext id={TASKS} items={ids} strategy={strategy}>
            <TaskRows rows={loose.rows} label={project.name} sortable />
          </SortableContext>
          {draggedId && loose.rows.length === 0 && own.length > 0 && (
            <EmptyDrop projectId={project.id} sectionId={null} label="No section" />
          )}
          <AddTask defaults={{ projectId: project.id }} />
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
        const all = tasks.filter((task) => task.sectionId === section.id).length;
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
                total={all}
                collapsed={group.collapsed}
                listId={listId}
                headingId={headingId}
              />
            </SortableContext>
            {!group.collapsed && !movingSection && (
              <div id={listId}>
                <SortableContext id={TASKS} items={ids} strategy={strategy}>
                  <TaskRows rows={group.rows} label={section.name} sortable />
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
