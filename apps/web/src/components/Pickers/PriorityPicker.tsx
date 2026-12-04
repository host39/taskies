import { moveFocus } from "@web/components/Menu/Menu";
import { Popover } from "@web/components/Popover/Popover";
import {
  PRIORITIES,
  type Priority,
  priorityColor,
  priorityTag,
  toPriority,
} from "@web/views/priority";
import { LuCheck, LuFlag } from "react-icons/lu";

type PriorityPickerProps = {
  value: number;
  onChange: (priority: Priority) => void;
};

/** The flag button and its menu of the four priorities. */
export function PriorityPicker({ value, onChange }: PriorityPickerProps) {
  const current = toPriority(value);
  const name = PRIORITIES.find((item) => item.value === current)?.name ?? "Priority 4";

  return (
    <Popover
      role="menu"
      label="Priority"
      align="start"
      className="min-w-44 py-1"
      trigger={(props) => (
        <button type="button" className="chip" aria-label={`Priority: ${name}`} {...props}>
          <LuFlag
            aria-hidden
            size={14}
            style={{ color: priorityColor(current) }}
            fill={current === 4 ? "none" : "currentColor"}
          />
          {priorityTag(current) || "Priority"}
        </button>
      )}
    >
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
