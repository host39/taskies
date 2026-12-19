import { useHelperLoading, useHelperReady } from "@web/assistant/hooks";
import { Chat, type ChatState } from "@web/components/Assistant/Chat";
import { PageTitle } from "@web/components/Layout/PageTitle";
import { usePhone } from "@web/components/Shell/usePhone";
import { StatusNotice } from "@web/components/Status/StatusNotice";
import path from "@web/routes/path";
import { Navigate, useLocation } from "react-router-dom";

/** The AI helper's chat (#14). */
export default function AssistantPage() {
  const ready = useHelperReady();
  const loading = useHelperLoading();
  const phone = usePhone();
  const { state } = useLocation();
  if (!ready && !loading) return <Navigate to={path.inbox} replace />;
  if (ready && !phone) {
    const draft = (state as ChatState | null)?.draft;
    return <Navigate to={path.inbox} state={{ draft, openAssistant: true }} replace />;
  }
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
