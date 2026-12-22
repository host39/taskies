import { useHelperReady } from "@web/assistant/hooks";
import { SECTIONS, type SectionId } from "@web/components/Settings/sections";
import { settingsPath } from "@web/routes/path";
import { LuChevronRight } from "react-icons/lu";
import { Link } from "react-router-dom";

/** The list of settings: a column beside the open one, or the whole screen on a phone. */
export function SettingsNav({ current }: { current?: SectionId }) {
  const helper = useHelperReady();
  const ids = (Object.keys(SECTIONS) as SectionId[]).filter((id) => id !== "assistant" || helper);
  return (
    <nav aria-label="Settings" className="settings-nav">
      {ids.map((id) => {
        const { title, Icon } = SECTIONS[id];
        return (
          <Link
            key={id}
            to={settingsPath(id)}
            aria-current={id === current ? "page" : undefined}
            className="nav-item"
          >
            <Icon aria-hidden size={18} className="shrink-0 md:hidden" />
            <span className="flex-1">{title}</span>
            <LuChevronRight aria-hidden size={18} className="shrink-0 text-faint md:hidden" />
          </Link>
        );
      })}
    </nav>
  );
}
