import { Chat } from "@web/components/Assistant/Chat";
import { PageTitle } from "@web/components/Layout/PageTitle";

/** The AI helper's chat (#14). */
export default function AssistantPage() {
  return (
    <>
      <PageTitle page="AI Helper" />
      <Chat />
    </>
  );
}
