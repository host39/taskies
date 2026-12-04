import { ThemeSwitcher } from "@web/components/ThemeSwitcher/ThemeSwitcher";
import { LuKeyboard, LuPanelLeft, LuPlus } from "react-icons/lu";

type TopBarProps = {
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  onQuickAdd: () => void;
  onHelp: () => void;
};

export function TopBar({ sidebarOpen, onToggleSidebar, onQuickAdd, onHelp }: TopBarProps) {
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
      <div className="flex-1" />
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
      <div className="ml-1">
        <ThemeSwitcher />
      </div>
    </header>
  );
}
