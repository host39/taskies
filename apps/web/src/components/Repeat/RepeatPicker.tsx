import { type Due, describeRecurrence, type Recurrence, recurrencePresets } from "@taskies/wasm";
import { moveFocus } from "@web/components/Menu/Menu";
import { Popover, type TriggerProps } from "@web/components/Popover/Popover";
import { RepeatDialog } from "@web/components/Repeat/RepeatDialog";
import { type ReactNode, useState } from "react";
import { LuCheck, LuRepeat, LuSlidersHorizontal, LuX } from "react-icons/lu";

type RepeatPickerProps = {
  value: Recurrence | null;
  /** The task's due date; the presets and the custom dialog count from today without one. */
  due: Due | null;
  today: string;
  onChange: (recurrence: Recurrence | null) => void;
  /** Draws another button that opens the menu (the phone sheet's row), given the rule in words. */
  trigger?: (props: TriggerProps, text: string) => ReactNode;
};

function same(a: Recurrence | null, b: Recurrence | null): boolean {
  return a?.rule === b?.rule && a?.fromCompletion === b?.fromCompletion;
}

/**
 * The repeat button, as in Tasks.org: "Does not repeat" opens the presets for the due date and
 * "Custom..."; once set, the button reads the rule in words ("Every week on Mon, Thu").
 */
export function RepeatPicker({ value, due, today, onChange, trigger }: RepeatPickerProps) {
  const [custom, setCustom] = useState(false);
  const anchor = due ?? { date: today, time: null };
  const text = value ? describeRecurrence(value, due) : "Does not repeat";

  return (
    <>
      <Popover
        role="menu"
        label="Repeat"
        align="start"
        className="min-w-64 py-1"
        trigger={(props) =>
          trigger ? (
            trigger(props, text)
          ) : (
            <button
              type="button"
              className={`chip max-w-72 ${value ? "text-accent-text" : ""}`}
              aria-label={`Repeat: ${text}`}
              {...props}
            >
              <LuRepeat aria-hidden size={14} className={value ? undefined : "text-muted"} />
              <span className="truncate">{text}</span>
            </button>
          )
        }
      >
        {(close) => (
          // biome-ignore lint/a11y/noStaticElementInteractions: arrow keys move between the items
          <div onKeyDown={moveFocus}>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={value === null}
              className="menu-item"
              onClick={() => {
                close();
                onChange(null);
              }}
            >
              <LuX aria-hidden size={14} className="text-muted" />
              <span className="flex-1">Does not repeat</span>
              {value === null && <LuCheck aria-hidden size={14} className="text-accent-text" />}
            </button>
            {recurrencePresets(anchor).map((preset) => {
              const checked = same(value, preset.recurrence);
              return (
                <button
                  key={preset.recurrence.rule}
                  type="button"
                  role="menuitemradio"
                  aria-checked={checked}
                  className="menu-item"
                  onClick={() => {
                    close();
                    onChange(preset.recurrence);
                  }}
                >
                  <LuRepeat aria-hidden size={14} className="text-muted" />
                  <span className="flex-1">{preset.label}</span>
                  {checked && <LuCheck aria-hidden size={14} className="text-accent-text" />}
                </button>
              );
            })}
            <button
              type="button"
              role="menuitem"
              className="menu-item border-t border-line"
              onClick={() => {
                close();
                setCustom(true);
              }}
            >
              <LuSlidersHorizontal aria-hidden size={14} className="text-muted" />
              Custom...
            </button>
          </div>
        )}
      </Popover>
      <RepeatDialog
        open={custom}
        value={value}
        due={anchor.date}
        onSave={(recurrence) => {
          setCustom(false);
          onChange(recurrence);
        }}
        onClose={() => setCustom(false)}
      />
    </>
  );
}
