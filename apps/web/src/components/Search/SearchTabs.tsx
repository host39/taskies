import { useHelperReady } from "@web/assistant/hooks";
import path from "@web/routes/path";
import { LuSearch, LuSparkles } from "react-icons/lu";
import { NavLink } from "react-router-dom";

/** Search and Ask AI as two tabs above a phone's search page; nothing without a helper. */
export function SearchTabs() {
  if (!useHelperReady()) return null;
  return (
    <nav aria-label="Search or Ask AI" className="tab-list md:hidden">
      <NavLink to={path.search} replace className="tab">
        <LuSearch aria-hidden size={16} />
        Search
      </NavLink>
      <NavLink to={path.assistant} replace className="tab">
        <LuSparkles aria-hidden size={16} />
        Ask AI
      </NavLink>
    </nav>
  );
}
