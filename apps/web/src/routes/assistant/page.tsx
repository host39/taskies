import { useHelperLoading, useHelperReady } from "@web/assistant/hooks";
import { Chat } from "@web/components/Assistant/Chat";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import path from "@web/routes/path";
import { Navigate } from "react-router-dom";

/** The AI helper's chat (#14). */
export default function AssistantPage() {
  const ready = useHelperReady();
  const loading = useHelperLoading();
  if (!ready && !loading) return <Navigate to={path.inbox} replace />;
  return (
    <>
      <PageTitle page="AI Helper" />
      {loading ? (
        <StatusNotice tone="loading" title="Checking for the AI Helper…" className="mt-4" />
      ) : (
        <Chat />
      )}
    </>
  );
}
