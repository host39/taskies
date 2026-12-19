import { useHelperReady } from "@web/assistant/hooks";
import { Chat } from "@web/components/Assistant/Chat";
import { PageTitle } from "@web/components/Layout/PageTitle";
import path from "@web/routes/path";
import { Navigate } from "react-router-dom";

/** The AI helper's chat (#14). */
export default function AssistantPage() {
  if (!useHelperReady()) return <Navigate to={path.inbox} replace />;
  return (
    <>
      <PageTitle page="AI Helper" />
      <Chat />
    </>
  );
}
