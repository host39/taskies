import { useViewKeys } from "@web/components/Shell/viewKeys";
import type { ViewKey } from "@web/shortcuts";
import type { IconType } from "react-icons";
import { LuCalendar, LuKanban, LuList } from "react-icons/lu";

const LABELS: Record<ViewKey, { label: string; icon?: IconType }> = {
  list: { label: "List", icon: LuList },
  board: { label: "Board", icon: LuKanban },
  calendar: { label: "Calendar", icon: LuCalendar },
  week: { label: "Week" },
  month: { label: "Month" },
  year: { label: "Year" },
};

type ViewSwitchProps<Key extends ViewKey> = {
  views: readonly Key[];
  value: Key;
  onChange: (view: Key) => void;
};

/** How a page shows its tasks, as a segmented switch; `v` and a letter pick one too. */
export function ViewSwitch<Key extends ViewKey>({ views, value, onChange }: ViewSwitchProps<Key>) {
  useViewKeys((key) => {
    const view = views.find((item) => item === key);
    if (view) onChange(view);
  });
  return (
    <fieldset className="segments">
      <legend className="sr-only">View</legend>
      {views.map((view) => {
        const { label, icon: Icon } = LABELS[view];
        return (
          <button
            key={view}
            type="button"
            className="segment"
            aria-pressed={view === value}
            aria-label={label}
            onClick={() => onChange(view)}
          >
            {Icon && <Icon aria-hidden size={15} />}
            <span className={Icon ? "max-md:hidden" : undefined}>{label}</span>
          </button>
        );
      })}
    </fieldset>
  );
}
