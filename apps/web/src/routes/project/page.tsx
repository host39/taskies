import { PageTitle } from "@web/components/Layout/PageTitle";
import { TaskList } from "@web/components/TaskList/TaskList";
import { EmptyState } from "@web/components/View/EmptyState";
import { ViewHeader } from "@web/components/View/ViewHeader";
import path from "@web/routes/path";
import { inProject } from "@web/views/select";
import { useWorkspaceState } from "@web/workspace/hooks";
import { useState } from "react";
import { Link, Navigate, useParams } from "react-router-dom";

export default function ProjectPage() {
  const { id = "" } = useParams();
  return <ProjectView key={id} id={id} />;
}

function ProjectView({ id }: { id: string }) {
  const { projects, tasks } = useWorkspaceState();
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

  const listed = inProject(tasks, project.id, completed);
  return (
    <>
      <PageTitle page={project.name} />
      <ViewHeader
        title={project.name}
        completed={completed}
        onToggleCompleted={() => setCompleted((value) => !value)}
      />
      <TaskList label={project.name} tasks={listed} defaults={{ projectId: project.id }} />
      {listed.length === 0 && (
        <EmptyState title="No tasks here yet">
          Add the first one to get this project moving.
        </EmptyState>
      )}
    </>
  );
}
