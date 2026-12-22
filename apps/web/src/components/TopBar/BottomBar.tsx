import { TimerPill } from "@web/components/Time/TimerPill";
import path from "@web/routes/path";
import type { IconType } from "react-icons";
import { LuCalendar, LuCalendarCheck, LuMenu, LuPlus, LuSearch } from "react-icons/lu";
import { Link, matchPath, useLocation } from "react-router-dom";

type BottomBarProps = {
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  /** No add button where there is nothing to add (settings, the AI helper). */
  onQuickAdd?: () => void;
};

const TABS: readonly { label: string; to: string; also: string[]; icon: IconType }[] = [
  { label: "Today", to: path.today, also: [], icon: LuCalendarCheck },
  { label: "Upcoming", to: path.upcoming, also: [], icon: LuCalendar },
  { label: "Search", to: path.search, also: [path.assistant], icon: LuSearch },
];

/**
 * The bar at the bottom of a phone screen, in reach of a thumb: Today, Upcoming, Search, and
 * Browse, which opens the drawer with everything else. The running timer sits above it, and the
 * round add button floats over the page.
 */
export function BottomBar({ sidebarOpen, onToggleSidebar, onQuickAdd }: BottomBarProps) {
  const { pathname } = useLocation();
  const on = TABS.find((tab) => [tab.to, ...tab.also].some((item) => matchPath(item, pathname)));
  return (
    <div className="bottom-bar">
      {onQuickAdd && (
        <button type="button" className="fab" aria-label="Quick Add" onClick={onQuickAdd}>
          <LuPlus aria-hidden size={28} />
        </button>
      )}
      <TimerPill />
      <nav aria-label="Phone" className="grid grid-cols-4">
        {TABS.map((tab) => (
          <Link
            key={tab.to}
            to={tab.to}
            className="bar-tab"
            aria-current={tab === on ? "page" : undefined}
          >
            <tab.icon aria-hidden size={22} />
            {tab.label}
          </Link>
        ))}
        <button
          type="button"
          className="bar-tab"
          data-active={on === undefined || undefined}
          aria-expanded={sidebarOpen}
          aria-controls="sidebar"
          onClick={onToggleSidebar}
        >
          <LuMenu aria-hidden size={22} />
          Browse
        </button>
      </nav>
    </div>
  );
}
