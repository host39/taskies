const path = {
  home: "/",
  inbox: "/inbox",
  today: "/today",
  upcoming: "/upcoming",
  calendar: "/calendar",
  time: "/time",
  project: "/projects/:id",
  label: "/labels/:id",
  filter: "/filters/:id",
  search: "/search",
  completed: "/completed",
  all: "/all",
  noDate: "/no-date",
  settings: "/settings",
  assistant: "/assistant",
  authCallback: "/auth/callback",
  authEmail: "/auth/email",
  notFound: "*",
};

/** The address of a project's page. */
export function projectPath(id: string): string {
  return `/projects/${encodeURIComponent(id)}`;
}

/** The address of a label's page. */
export function labelPath(id: string): string {
  return `/labels/${encodeURIComponent(id)}`;
}

/** The address of a saved filter's page. */
export function filterPath(id: string): string {
  return `/filters/${encodeURIComponent(id)}`;
}

/** The address of the search page for `query`. */
export function searchPath(query: string): string {
  return query ? `/search?q=${encodeURIComponent(query)}` : "/search";
}

export default path;
