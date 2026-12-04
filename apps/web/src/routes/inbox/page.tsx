import { PageTitle } from "@web/components/Layout/PageTitle";
import { TaskList } from "@web/components/TaskList/TaskList";
import { EmptyState } from "@web/components/View/EmptyState";
import { ViewHeader } from "@web/components/View/ViewHeader";
import { inProject } from "@web/views/select";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useState } from "react";

export default function InboxPage() {
  const workspace = useWorkspace();
  const { tasks } = useWorkspaceState();
  const [completed, setCompleted] = useState(false);
  const inbox = workspace.inbox();
  const listed = inProject(tasks, inbox.id, completed);

  return (
    <>
      <PageTitle page="Inbox" />
      <ViewHeader
        title="Inbox"
        completed={completed}
        onToggleCompleted={() => setCompleted((value) => !value)}
      />
      <TaskList label="Inbox" tasks={listed} layout="tree" defaults={{ projectId: inbox.id }} />
      {listed.length === 0 && (
        <EmptyState title="Your Inbox is clear">
          Capture anything on your mind with Add task, or press Q from anywhere.
        </EmptyState>
      )}
    </>
  );
}
