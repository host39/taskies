import { PageTitle } from "@web/components/Layout/PageTitle";
import { useUi } from "@web/components/Shell/ui";
import { TaskList } from "@web/components/TaskList/TaskList";
import { EmptyState } from "@web/components/View/EmptyState";
import { ViewHeader } from "@web/components/View/ViewHeader";
import { shortDate } from "@web/views/dates";
import { todaySections } from "@web/views/select";
import { useWorkspaceState } from "@web/workspace/hooks";
import { useMemo, useState } from "react";

export default function TodayPage() {
  const { tasks } = useWorkspaceState();
  const { today } = useUi();
  const [completed, setCompleted] = useState(false);
  const sections = useMemo(() => todaySections(tasks, today, completed), [tasks, today, completed]);
  const empty = sections.overdue.length === 0 && sections.today.length === 0;

  return (
    <>
      <PageTitle page="Today" />
      <ViewHeader
        title="Today"
        subtitle={shortDate(today, today)}
        completed={completed}
        onToggleCompleted={() => setCompleted((value) => !value)}
      />
      {sections.overdue.length > 0 && (
        <section aria-labelledby="overdue-heading" className="mb-6">
          <h2 id="overdue-heading" className="section-heading">
            Overdue
          </h2>
          <TaskList label="Overdue" tasks={sections.overdue} mixed />
        </section>
      )}
      <section aria-labelledby="today-heading">
        {sections.overdue.length > 0 && (
          <h2 id="today-heading" className="section-heading">
            {shortDate(today, today)} <span className="font-normal text-muted">Today</span>
          </h2>
        )}
        <TaskList label="Due today" tasks={sections.today} mixed defaults={{ date: today }} />
      </section>
      {empty && (
        <EmptyState title="All clear for today">
          Nothing due. Enjoy the rest of your day.
        </EmptyState>
      )}
    </>
  );
}
