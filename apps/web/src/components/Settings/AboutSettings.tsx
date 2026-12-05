import { PrefGroup, PrefItem, PrefLink, Prefs } from "@web/components/Settings/Pref";
import { APP_VERSION } from "@web/version";
import { LuCode, LuInfo } from "react-icons/lu";

const REPO = "https://github.com/host39/taskies";

/** Settings, "About": the app's name, version and source code. */
export function AboutSettings() {
  return (
    <Prefs>
      <PrefGroup label="About Taskies">
        <PrefItem
          icon={<LuInfo aria-hidden size={24} />}
          title="Taskies"
          summary={`Version ${APP_VERSION}`}
        />
        <PrefLink
          href={REPO}
          icon={<LuCode aria-hidden size={24} />}
          title="Source code on GitHub"
          summary="github.com/host39/taskies"
        />
      </PrefGroup>
    </Prefs>
  );
}
