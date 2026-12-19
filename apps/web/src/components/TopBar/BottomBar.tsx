import { TimerPill } from "@web/components/Time/TimerPill";
import { HelperLink } from "@web/components/TopBar/HelperLink";
import { SyncIndicator } from "@web/components/TopBar/SyncIndicator";
import path from "@web/routes/path";
import { LuMenu, LuPlus, LuSearch } from "react-icons/lu";
import { Link } from "react-router-dom";

type BottomBarProps = {
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  /** No add button where there is nothing to add (settings, the AI helper). */
  onQuickAdd?: () => void;
};

/**
 * The bar at the bottom of a phone screen, in reach of a thumb: the drawer, search, the AI helper
 * once it is set up, the running timer, a sync problem when there is one (a pull down syncs),
 * and the big add button.
 */
export function BottomBar({ sidebarOpen, onToggleSidebar, onQuickAdd }: BottomBarProps) {
  return (
    <nav
      aria-label="Phone"
      className="bottom-bar fixed inset-x-0 bottom-0 z-20 flex items-center gap-1 bg-sidebar pt-2 pr-[calc(1rem+var(--safe-right))] pb-[calc(0.5rem+var(--safe-bottom))] pl-[calc(0.5rem+var(--safe-left))] shadow-[0_-1px_0_var(--line)] md:hidden"
    >
      <button
        type="button"
        className="bar-button"
        aria-label={sidebarOpen ? "Close menu" : "Open menu"}
        aria-expanded={sidebarOpen}
        aria-controls="sidebar"
        onClick={onToggleSidebar}
      >
        <LuMenu aria-hidden size={24} />
      </button>
      <Link to={path.search} className="bar-button" aria-label="Search">
        <LuSearch aria-hidden size={22} />
      </Link>
      <HelperLink className="bar-button" size={22} />
      <div className="flex min-w-0 flex-1 items-center gap-2 px-1">
        <TimerPill />
        <SyncIndicator quiet />
      </div>
      {onQuickAdd && (
        <button type="button" className="fab" aria-label="Quick Add" onClick={onQuickAdd}>
          <LuPlus aria-hidden size={28} />
        </button>
      )}
    </nav>
  );
}
