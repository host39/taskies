import { PageTitle } from "@web/components/Layout/PageTitle";
import { SettingsNav } from "@web/components/Settings/SettingsNav";
import { usePhone } from "@web/components/Shell/usePhone";
import { ViewHeader } from "@web/components/View/ViewHeader";
import { SettingsSection } from "@web/routes/settings/section";

/** Settings: the list of sections on a phone; beside the first section on wider screens. */
export default function SettingsPage() {
  if (!usePhone()) return <SettingsSection id="general" />;
  return (
    <>
      <PageTitle page="Settings" />
      <ViewHeader title="Settings" />
      <SettingsNav />
    </>
  );
}
