import path from "@web/routes/path";
import type { Snapshot } from "@web/store/types";
import type { CalendarFilter } from "@web/views/calendar";
import { type RefObject, useEffect } from "react";
import { matchPath, useOutletContext } from "react-router-dom";

type CalendarScope = {
  page: "Calendar";
  mode: string;
  from: string;
  to: string;
  selected: string;
  filter: CalendarFilter;
};

type TimeScope = {
  page: "Time";
  period: string;
  from: string;
  to: string;
  groupBy: string;
};

export type ViewDetails = CalendarScope | TimeScope;
export type ViewDetailsRef = RefObject<ViewDetails | undefined>;

const FIXED: Record<string, string> = {
  [path.inbox]: "Inbox",
  [path.today]: "Today",
  [path.upcoming]: "Upcoming",
  [path.calendar]: "Calendar",
  [path.time]: "Time",
  [path.completed]: "Completed",
  [path.all]: "All Tasks",
  [path.noDate]: "No Due Date",
  [path.search]: "Search",
};

export function useViewDetails(details: ViewDetails): void {
  const scope = useOutletContext<ViewDetailsRef | null>();
  useEffect(() => {
    if (!scope) return;
    scope.current = details;
    return () => {
      if (scope.current === details) scope.current = undefined;
    };
  }, [scope, details]);
}

export function assistantView(
  pathname: string,
  search: string,
  snapshot: Snapshot,
  details: ViewDetails | undefined,
  hidden: ReadonlySet<string>
): object | undefined {
  const page = FIXED[pathname];
  if (page === "Calendar" && details?.page === page) {
    const { filter, ...calendar } = details;
    const projectHidden = Boolean(filter.projectId && hidden.has(filter.projectId));
    return {
      ...calendar,
      filters: {
        includeCompleted: filter.completed,
        project: projectHidden ? undefined : named(snapshot.projects, filter.projectId),
        projectHidden: projectHidden || undefined,
        label: named(snapshot.labels, filter.labelId),
        priority: filter.priority === 4 ? undefined : filter.priority,
      },
    };
  }
  if (page === "Time" && details?.page === page) return details;
  if (page === "Search") {
    return { page, query: hidden.size === 0 ? new URLSearchParams(search).get("q") : undefined };
  }
  if (page) return { page };

  const project = matchPath(path.project, pathname)?.params.id;
  if (project) {
    if (hidden.has(project)) return { page: "Project", projectHidden: true };
    return { page: "Project", project: named(snapshot.projects, project) };
  }
  const label = matchPath(path.label, pathname)?.params.id;
  if (label) return { page: "Label", label: named(snapshot.labels, label) };
  const filter = matchPath(path.filter, pathname)?.params.id;
  if (filter) {
    const saved = snapshot.filters.find(({ id }) => id === filter);
    return {
      page: "Saved Filter",
      filter: hidden.size > 0 || !saved ? undefined : { name: saved.name, query: saved.query },
    };
  }
}

function named<T extends { id: string; name: string }>(items: T[], id: string) {
  const item = items.find((row) => row.id === id);
  if (item) return { id: item.id, name: item.name };
}
