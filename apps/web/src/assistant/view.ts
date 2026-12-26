import path from "@web/routes/path";
import type { Snapshot } from "@web/store/types";
import { projectAccounts } from "@web/sync/outbox";
import type { Scope } from "@web/views/scope";
import { type RefObject, useEffect, useMemo } from "react";
import { matchPath, useLocation, useOutletContext } from "react-router-dom";

type UpcomingScope = {
  page: "Upcoming";
  mode: string;
  from: string;
  to: string;
  selected: string;
  filter: Scope;
};

type TimeScope = {
  page: "Time";
  period: string;
  from: string;
  to: string;
  groupBy: string;
};

type FilteredScope = { page: "Filtered"; pathname: string; filter: Scope };

export type ViewDetails = UpcomingScope | TimeScope | FilteredScope;
export type ViewDetailsRef = RefObject<ViewDetails | undefined>;

const FIXED: Record<string, string> = {
  [path.inbox]: "Inbox",
  [path.today]: "Today",
  [path.upcoming]: "Upcoming",
  [path.time]: "Time",
  [path.completed]: "Completed",
  [path.all]: "All Tasks",
  [path.noDate]: "No Due Date",
  [path.search]: "Search",
};

export function useViewDetails(details: ViewDetails | undefined): void {
  const scope = useOutletContext<ViewDetailsRef | null>();
  useEffect(() => {
    if (!scope || !details) return;
    scope.current = details;
    return () => {
      if (scope.current === details) scope.current = undefined;
    };
  }, [scope, details]);
}

export function useFilterDetails(filter: Scope): void {
  const { pathname } = useLocation();
  const details = useMemo<FilteredScope>(
    () => ({ page: "Filtered", pathname, filter }),
    [pathname, filter]
  );
  // Upcoming supplies its filter along with the calendar period.
  useViewDetails(pathname === path.upcoming ? undefined : details);
}

export function assistantView(
  pathname: string,
  search: string,
  snapshot: Snapshot,
  details: ViewDetails | undefined,
  hidden: ReadonlySet<string>
): object | undefined {
  const page = FIXED[pathname];
  if (page === "Upcoming" && details?.page === page) {
    const { filter, ...calendar } = details;
    return { ...calendar, filters: describeFilters(filter, snapshot, hidden) };
  }
  if (page === "Time" && details?.page === page) return details;
  const scope =
    details?.page === "Filtered" && details.pathname === pathname ? details.filter : undefined;
  const filters = scope && describeFilters(scope, snapshot, hidden);
  if (page === "Search") {
    return {
      page,
      query: hidden.size === 0 ? new URLSearchParams(search).get("q") : undefined,
      filters,
    };
  }
  if (page) return { page, filters };
  const view = namedView(pathname, snapshot, hidden);
  if (view) return { ...view, filters };
}

function namedView(pathname: string, snapshot: Snapshot, hidden: ReadonlySet<string>) {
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

function describeFilters(filter: Scope, snapshot: Snapshot, hidden: ReadonlySet<string>) {
  const projectHidden = Boolean(filter.projectId && hidden.has(filter.projectId));
  const { accountId } = filter;
  // The caller has already removed projects outside the helper's grants.
  const source =
    accountId === undefined
      ? undefined
      : {
          local: accountId === null,
          projectIds: [...projectAccounts(snapshot.projects)]
            .filter(([id, owner]) => !hidden.has(id) && owner === accountId)
            .map(([id]) => id),
        };
  return {
    includeCompleted: filter.completed,
    project: projectHidden ? undefined : named(snapshot.projects, filter.projectId),
    projectHidden: projectHidden || undefined,
    label: named(snapshot.labels, filter.labelId),
    priority: filter.priority === 4 ? undefined : filter.priority,
    source,
  };
}

function named<T extends { id: string; name: string }>(items: T[], id: string) {
  const item = items.find((row) => row.id === id);
  if (item) return { id: item.id, name: item.name };
}
