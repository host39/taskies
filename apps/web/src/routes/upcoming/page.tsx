import { PageTitle } from "@web/components/Layout/PageTitle";
import { useUi } from "@web/components/Shell/ui";
import { TaskList } from "@web/components/TaskList/TaskList";
import { EmptyState } from "@web/components/View/EmptyState";
import { ViewHeader } from "@web/components/View/ViewHeader";
import { addDays, dayHeading, shortDate } from "@web/views/dates";
import { inView, UPCOMING_DAYS, upcomingDays } from "@web/views/select";
import { useWorkspaceState } from "@web/workspace/hooks";
import { useMemo, useState } from "react";

export default function UpcomingPage() {
  const { tasks } = useWorkspaceState();
  const { today } = useUi();
  const [completed, setCompleted] = useState(false);
  const dates = useMemo(
    () => Array.from({ length: UPCOMING_DAYS + 1 }, (_, index) => addDays(today, index)),
    [today]
  );
  const days = useMemo(
    () => upcomingDays(tasks, today, dates, completed),
    [tasks, today, dates, completed]
  );
  const overdue = useMemo(
    () => inView(tasks, { kind: "overdue" }, today, completed),
    [tasks, today, completed]
  );
  const empty = overdue.length === 0 && days.every((day) => day.tasks.length === 0);

  return (
    <>
      <PageTitle page="Upcoming" />
      <ViewHeader
        title="Upcoming"
        subtitle="The next 7 days"
        completed={completed}
        onToggleCompleted={() => setCompleted((value) => !value)}
      />
      {empty && (
        <EmptyState title="Nothing planned for the next 7 days">
          Give a task a due date and it shows up here.
        </EmptyState>
      )}
      {overdue.length > 0 && (
        <section aria-labelledby="upcoming-overdue" className="mb-6">
          <h2 id="upcoming-overdue" className="section-heading">
            Overdue
          </h2>
          <TaskList label="Overdue" tasks={overdue} mixed />
        </section>
      )}
      {days.map(({ date, tasks: listed }) => {
        const heading = dayHeading(date, today);
        const id = `day-${date}`;
        return (
          <section key={date} aria-labelledby={id} className="mb-6">
            <h2 id={id} className="section-heading">
              {heading === shortDate(date, today) ? (
                heading
              ) : (
                <>
                  {shortDate(date, today)} <span className="font-normal text-muted">{heading}</span>
                </>
              )}
            </h2>
            <TaskList label={heading} tasks={listed} mixed defaults={{ date }} />
          </section>
        );
      })}
    </>
  );
}
