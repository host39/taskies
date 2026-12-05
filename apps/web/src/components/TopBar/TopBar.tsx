import { SearchBox } from "@web/components/Search/SearchBox";
import { ThemeSwitcher } from "@web/components/ThemeSwitcher/ThemeSwitcher";
import { TimerPill } from "@web/components/Time/TimerPill";
import { SyncIndicator } from "@web/components/TopBar/SyncIndicator";
import path from "@web/routes/path";
import type { Ref } from "react";
import { LuKeyboard, LuPanelLeft, LuPlus, LuSettings } from "react-icons/lu";
import { Link } from "react-router-dom";

type TopBarProps = {
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  onQuickAdd: () => void;
  onHelp: () => void;
  search?: Ref<HTMLInputElement>;
};

export function TopBar({ sidebarOpen, onToggleSidebar, onQuickAdd, onHelp, search }: TopBarProps) {
  return (
    <header className="sticky top-0 z-20 flex h-12 items-center gap-1 bg-canvas/90 px-3 backdrop-blur">
      <button
        type="button"
        className="icon-button"
        aria-label={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
        aria-expanded={sidebarOpen}
        aria-controls="sidebar"
        title={sidebarOpen ? "Hide sidebar (M)" : "Show sidebar (M)"}
        onClick={onToggleSidebar}
      >
        <LuPanelLeft aria-hidden size={18} />
      </button>
      <div className="flex min-w-0 flex-1 justify-center px-1">
        <SearchBox ref={search} />
      </div>
      <TimerPill />
      <SyncIndicator />
      <button
        type="button"
        className="icon-button"
        aria-label="Add task"
        title="Add task (Q)"
        onClick={onQuickAdd}
      >
        <LuPlus aria-hidden size={18} />
      </button>
      <button
        type="button"
        className="icon-button"
        aria-label="Keyboard shortcuts"
        title="Keyboard shortcuts (?)"
        onClick={onHelp}
      >
        <LuKeyboard aria-hidden size={18} />
      </button>
      <Link to={path.settings} className="icon-button" aria-label="Settings" title="Settings">
        <LuSettings aria-hidden size={18} />
      </Link>
      <div className="ml-1">
        <ThemeSwitcher />
      </div>
    </header>
  );
}
