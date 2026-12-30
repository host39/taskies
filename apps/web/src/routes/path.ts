const path = {
  home: "/",
  inbox: "/inbox",
  today: "/today",
  upcoming: "/upcoming",
  time: "/time",
  project: "/projects/:id",
  label: "/labels/:id",
  filters: "/filters",
  filter: "/filters/:id",
  search: "/search",
  completed: "/completed",
  all: "/all",
  noDate: "/no-date",
  settings: "/settings",
  settingsSection: "/settings/:section",
  assistant: "/assistant",
  authCallback: "/auth/callback",
  authCaptcha: "/auth/captcha",
  authEmail: "/auth/email",
  authEnroll: "/auth/enroll",
  authRecover: "/auth/recover",
  authSignup: "/auth/signup",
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

/** The address of a settings section ("accounts", "look"). */
export function settingsPath(section: string): string {
  return `/settings/${encodeURIComponent(section)}`;
}

/** The address of the search page for `query`. */
export function searchPath(query: string): string {
  return query ? `/search?q=${encodeURIComponent(query)}` : "/search";
}

/**
 * What a link into the app asks for besides its page (the Android widgets use these):
 * `?task=<id>` opens a task, `?add=1` opens quick add. `rest` is the query without them.
 */
export function linkActions(search: string): { task: string | null; add: boolean; rest: string } {
  const params = new URLSearchParams(search);
  const task = params.get("task") || null;
  const add = params.get("add") === "1";
  params.delete("task");
  if (add) params.delete("add");
  const rest = params.toString();
  return { task, add, rest: rest ? `?${rest}` : "" };
}

export default path;
