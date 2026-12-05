import { APP_VERSION } from "@web/version";
import { LuExternalLink } from "react-icons/lu";

const REPO = "https://github.com/host39/taskies";

/** Settings, "About": the app's name, version and source code. */
export function AboutSettings() {
  return (
    <section aria-label="About Taskies" className="mb-10">
      <div className="card-group">
        <div className="card-row hover:bg-card">
          <span className="flex-1">Taskies</span>
          <span className="text-sm text-muted">Version {APP_VERSION}</span>
        </div>
        <a href={REPO} target="_blank" rel="noreferrer" className="card-row">
          <span className="flex-1">Source code on GitHub</span>
          <LuExternalLink aria-hidden size={18} className="text-muted" />
        </a>
      </div>
    </section>
  );
}
