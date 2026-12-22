import { PageTitle } from "@web/components/Layout/PageTitle";
import { EmptyState } from "@web/components/View/EmptyState";
import path from "@web/routes/path";
import { Link } from "react-router-dom";

/** The page of a project, label or filter that no longer exists. */
export function NotFound({ what }: { what: "Project" | "Label" | "Filter" }) {
  return (
    <>
      <PageTitle page={`${what} Not Found`} />
      <EmptyState title={`This ${what.toLowerCase()} does not exist`}>
        It may have been deleted.
      </EmptyState>
      <p className="text-center">
        <Link to={path.inbox} className="text-sm font-semibold text-accent-text hover:underline">
          Go to Inbox
        </Link>
      </p>
    </>
  );
}
