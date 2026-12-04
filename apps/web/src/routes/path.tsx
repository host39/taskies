const path = {
  home: "/",
  inbox: "/inbox",
  today: "/today",
  upcoming: "/upcoming",
  project: "/projects/:id",
  notFound: "*",
};

/** The address of a project's page. */
export function projectPath(id: string): string {
  return `/projects/${encodeURIComponent(id)}`;
}

export default path;
