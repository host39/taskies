import { Popover } from "@web/components/Popover/Popover";
import type { KeyboardEvent } from "react";
import type { IconType } from "react-icons";
import { LuEllipsis } from "react-icons/lu";

export type MenuItem = {
  label: string;
  icon?: IconType;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
};

type MenuProps = {
  /** The trigger's accessible name ("Options for Work"). */
  label: string;
  items: MenuItem[];
  /** Extra classes for the trigger (hover-only visibility, size). */
  className?: string;
};

/** Arrow keys, Home, and End move between menu items. */
export function moveFocus(event: KeyboardEvent<HTMLElement>): void {
  const items = [
    ...event.currentTarget.querySelectorAll<HTMLElement>("[role^=menuitem]:not(:disabled)"),
  ];
  const at = items.indexOf(document.activeElement as HTMLElement);
  let next: number | null = null;
  if (event.key === "ArrowDown") next = (at + 1) % items.length;
  else if (event.key === "ArrowUp") next = (at - 1 + items.length) % items.length;
  else if (event.key === "Home") next = 0;
  else if (event.key === "End") next = items.length - 1;
  if (next === null) return;
  event.preventDefault();
  items[next]?.focus();
}

/**
 * A "..." button with a menu of actions. On touch screens the button takes a 44px target without
 * growing its row; on a phone the menu opens as a sheet from the bottom edge (`Popover`).
 */
export function Menu({ label, items, className }: MenuProps) {
  return (
    <Popover
      role="menu"
      label={label}
      className="min-w-48 py-1"
      trigger={(props) => (
        <button
          type="button"
          aria-label={label}
          className={`icon-button size-7 pointer-coarse:-m-2 pointer-coarse:size-11 ${className ?? ""}`}
          {...props}
        >
          <LuEllipsis aria-hidden size={16} />
        </button>
      )}
    >
      {(close) => (
        // biome-ignore lint/a11y/noStaticElementInteractions: arrow keys move between the items
        <div onKeyDown={moveFocus}>
          {items.map(({ label: text, icon: Icon, onSelect, danger, disabled }) => (
            <button
              key={text}
              type="button"
              role="menuitem"
              disabled={disabled}
              className={`menu-item ${danger ? "text-overdue" : ""}`}
              onClick={() => {
                close();
                onSelect();
              }}
            >
              {Icon && <Icon aria-hidden size={14} className={danger ? undefined : "text-muted"} />}
              {text}
            </button>
          ))}
        </div>
      )}
    </Popover>
  );
}
