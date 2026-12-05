import { toggleCollapsed } from "@web/components/Shell/collapsed";
import type { IconType } from "react-icons";
import { LuChevronDown, LuPlus } from "react-icons/lu";

type DrawerHeadingProps = {
  id: string;
  title: string;
  Icon: IconType;
  /** The `collapsed.ts` key that hides the group's list. */
  collapseKey: string;
  collapsed: boolean;
  /** The list the toggle shows and hides. */
  controls: string;
  addLabel: string;
  onAdd: () => void;
};

/**
 * A group's heading in the sidebar: a small caps title on wide screens; on a phone a full row
 * with an icon, a collapse arrow, and an add button, like the drawer of Tasks.org.
 */
export function DrawerHeading({
  id,
  title,
  Icon,
  collapseKey,
  collapsed,
  controls,
  addLabel,
  onAdd,
}: DrawerHeadingProps) {
  return (
    <div className="drawer-heading">
      <Icon aria-hidden size={22} className="hidden shrink-0 text-fg max-md:block" />
      <h2 id={id} className="sidebar-heading flex-1">
        {title}
      </h2>
      <button
        type="button"
        className="icon-button size-7 max-md:size-11"
        aria-label={collapsed ? `Show ${title.toLowerCase()}` : `Hide ${title.toLowerCase()}`}
        aria-expanded={!collapsed}
        aria-controls={controls}
        onClick={() => toggleCollapsed(collapseKey)}
      >
        <LuChevronDown
          aria-hidden
          size={18}
          className={`transition-transform max-md:size-6 ${collapsed ? "" : "rotate-180"}`}
        />
      </button>
      <button
        type="button"
        className="icon-button size-7 max-md:size-11"
        aria-label={addLabel}
        onClick={onAdd}
      >
        <LuPlus aria-hidden size={16} className="max-md:size-6" />
      </button>
    </div>
  );
}
