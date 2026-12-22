import { moveFocus } from "@web/components/Menu/Menu";
import { Popover, type TriggerProps } from "@web/components/Popover/Popover";
import { PRIORITIES, type Priority, priorityColor, toPriority } from "@web/views/priority";
import type { ReactNode } from "react";
import { LuCheck, LuFlag } from "react-icons/lu";

type PriorityPickerProps = {
  value: number;
  onChange: (priority: Priority) => void;
  /** Draws the button that opens the menu. */
  trigger: (props: TriggerProps) => ReactNode;
};

/** The menu of the four priorities. */
export function PriorityPicker({ value, onChange, trigger }: PriorityPickerProps) {
  const current = toPriority(value);

  return (
    <Popover role="menu" label="Priority" align="start" className="min-w-44 py-1" trigger={trigger}>
      {(close) => (
        // biome-ignore lint/a11y/noStaticElementInteractions: arrow keys move between the items
        <div onKeyDown={moveFocus}>
          {PRIORITIES.map((item) => (
            <button
              key={item.value}
              type="button"
              role="menuitemradio"
              aria-checked={item.value === current}
              className="menu-item"
              onClick={() => {
                close();
                onChange(item.value);
              }}
            >
              <LuFlag
                aria-hidden
                size={14}
                style={{ color: priorityColor(item.value) }}
                fill={item.value === 4 ? "none" : "currentColor"}
              />
              <span className="flex-1">{item.name}</span>
              {item.value === current && (
                <LuCheck aria-hidden size={14} className="text-accent-text" />
              )}
            </button>
          ))}
        </div>
      )}
    </Popover>
  );
}
