import { SearchBox } from "@web/components/Search/SearchBox";
import { TimerPill } from "@web/components/Time/TimerPill";
import { SyncIndicator } from "@web/components/TopBar/SyncIndicator";
import type { Ref } from "react";
import { LuPanelLeft, LuPlus, LuSparkles } from "react-icons/lu";

type TopBarProps = {
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  onQuickAdd: () => void;
  search?: Ref<HTMLInputElement>;
  onToggleHelper?: () => void;
  helperOpen: boolean;
};

/** The bar above the page on wide screens: sidebar, search, timer, sync, and add. */
export function TopBar({
  sidebarOpen,
  onToggleSidebar,
  onQuickAdd,
  search,
  helperOpen,
  onToggleHelper,
}: TopBarProps) {
  return (
    <header className="sticky top-0 z-20 hidden h-14 items-center gap-1 bg-canvas/90 px-3 backdrop-blur md:flex">
      <button
        type="button"
        className="icon-button"
        aria-label={sidebarOpen ? "Hide Sidebar" : "Show Sidebar"}
        aria-expanded={sidebarOpen}
        aria-controls="sidebar"
        title={sidebarOpen ? "Hide Sidebar (M)" : "Show Sidebar (M)"}
        onClick={onToggleSidebar}
      >
        <LuPanelLeft aria-hidden size={18} />
      </button>
      <div className="flex min-w-0 flex-1 justify-center px-1">
        <SearchBox ref={search} />
      </div>
      <TimerPill />
      <SyncIndicator />
      {onToggleHelper && (
        <button
          type="button"
          className="icon-button aria-expanded:bg-active aria-expanded:text-accent-text"
          aria-label="AI Helper"
          title="AI Helper"
          aria-expanded={helperOpen}
          aria-controls="assistant-sidebar"
          onClick={onToggleHelper}
        >
          <LuSparkles aria-hidden size={18} />
        </button>
      )}
      <button
        type="button"
        className="ml-1 inline-flex h-8 items-center gap-1.5 rounded-full bg-accent pr-3.5 pl-2.5 text-sm font-semibold text-accent-fg transition-colors hover:bg-accent-hover"
        title="Quick Add (Q)"
        onClick={onQuickAdd}
      >
        <LuPlus aria-hidden size={16} strokeWidth={2.5} />
        Quick Add
      </button>
    </header>
  );
}
