import { PageTitle } from "@web/components/Layout/PageTitle";
import { TaskList } from "@web/components/TaskList/TaskList";
import { EmptyState } from "@web/components/View/EmptyState";
import { ViewHeader } from "@web/components/View/ViewHeader";
import path from "@web/routes/path";
import { colorHex } from "@web/views/colors";
import { withLabel } from "@web/views/labels";
import { useWorkspaceState } from "@web/workspace/hooks";
import { useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";

export default function LabelPage() {
  const { id = "" } = useParams();
  return <LabelView key={id} id={id} />;
}

/** The tasks with one label, across projects. */
function LabelView({ id }: { id: string }) {
  const { labels, tasks } = useWorkspaceState();
  const [completed, setCompleted] = useState(false);
  const label = labels.find((item) => item.id === id);
  const listed = useMemo(() => withLabel(tasks, id, completed), [tasks, id, completed]);

  if (!label) {
    return (
      <>
        <PageTitle page="Label Not Found" />
        <EmptyState title="This label does not exist">It may have been deleted.</EmptyState>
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
      <PageTitle page={label.name} />
      <ViewHeader
        title={label.name}
        color={colorHex(label.color)}
        completed={completed}
        onToggleCompleted={() => setCompleted((value) => !value)}
      />
      <TaskList label={label.name} tasks={listed} mixed defaults={{ labels: [label.id] }} />
      {listed.length === 0 && (
        <EmptyState title="No tasks with this label">
          Add a task here, or pick this label in a task's details.
        </EmptyState>
      )}
    </>
  );
}
