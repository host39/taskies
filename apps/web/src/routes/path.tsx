const path = {
  home: "/",
  inbox: "/inbox",
  today: "/today",
  upcoming: "/upcoming",
  project: "/projects/:id",
  label: "/labels/:id",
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

export default path;
