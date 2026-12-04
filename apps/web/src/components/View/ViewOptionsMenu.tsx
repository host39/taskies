import type { GroupBy, Sort, SortKey } from "@taskies/wasm";
import { Popover } from "@web/components/Popover/Popover";
import type { ViewSettings } from "@web/components/View/useViewOptions";
import { GROUPS, SORT_KEYS, sameOptions } from "@web/views/options";
import { useId } from "react";
import { LuArrowDown, LuArrowUp, LuSlidersHorizontal } from "react-icons/lu";

type ViewOptionsMenuProps = {
  settings: ViewSettings;
  /** What no sort means in this view ("Manual" in projects, "Default" elsewhere). */
  natural?: string;
  /** Offers "Show tasks starting later" (Inbox, projects and labels). */
  later?: { show: boolean; onChange: (show: boolean) => void };
};

/** The "View" button and its options: sort, then-by sort, group, and what rows show. */
export function ViewOptionsMenu({ settings, natural = "Default", later }: ViewOptionsMenuProps) {
  const { options } = settings;
  const changed = !sameOptions(options, settings.defaults) || later?.show === true;
  return (
    <Popover
      label="View options"
      className="w-[min(20rem,calc(100vw-1rem))]"
      trigger={(props) => (
        <button
          type="button"
          className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs font-semibold transition-colors hover:bg-hover ${changed ? "text-accent-text" : "text-muted"}`}
          {...props}
        >
          <LuSlidersHorizontal aria-hidden size={14} />
          View
        </button>
      )}
    >
      {() => <Options settings={settings} natural={natural} later={later} />}
    </Popover>
  );
}

function Options({
  settings,
  natural,
  later,
}: Pick<ViewOptionsMenuProps, "settings" | "later"> & { natural: string }) {
  const { options, change, reset } = settings;
  const ids = { sort: useId(), next: useId(), group: useId() };
  const [first, second] = options.sort;

  const setSort = (index: 0 | 1, key: SortKey | "") => {
    const next: Sort[] = [...options.sort];
    if (!key) {
      change({ sort: index === 0 ? [] : next.slice(0, 1) });
      return;
    }
    next[index] = { key, descending: next[index]?.descending ?? false };
    change({ sort: next.filter(Boolean).slice(0, 2) });
  };

  const flip = (index: 0 | 1) => {
    const next = options.sort.map((sort, at) =>
      at === index ? { ...sort, descending: !sort.descending } : sort
    );
    change({ sort: next });
  };

  return (
    <div className="space-y-3 p-3">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-bold">View</h2>
        <button
          type="button"
          className="rounded px-1.5 py-0.5 text-xs font-semibold text-muted hover:bg-hover hover:text-fg"
          onClick={() => {
            reset();
            later?.onChange(false);
          }}
        >
          Reset
        </button>
      </div>
      <div className="grid grid-cols-[5rem_1fr_auto] items-center gap-x-2 gap-y-2 text-sm">
        <label htmlFor={ids.sort} className="text-muted">
          Sort by
        </label>
        <select
          id={ids.sort}
          data-autofocus
          className="text-field py-1"
          value={first?.key ?? ""}
          onChange={(event) => setSort(0, event.target.value as SortKey | "")}
        >
          <option value="">{natural}</option>
          {SORT_KEYS.map((item) => (
            <option key={item.key} value={item.key}>
              {item.label}
            </option>
          ))}
        </select>
        <Direction sort={first} onFlip={() => flip(0)} />
        <label htmlFor={ids.next} className="text-muted">
          Then by
        </label>
        <select
          id={ids.next}
          className="text-field py-1"
          disabled={!first}
          value={second?.key ?? ""}
          onChange={(event) => setSort(1, event.target.value as SortKey | "")}
        >
          <option value="">None</option>
          {SORT_KEYS.filter((item) => item.key !== first?.key).map((item) => (
            <option key={item.key} value={item.key}>
              {item.label}
            </option>
          ))}
        </select>
        <Direction sort={second} onFlip={() => flip(1)} />
        <label htmlFor={ids.group} className="text-muted">
          Group by
        </label>
        <select
          id={ids.group}
          className="text-field py-1"
          value={options.group}
          onChange={(event) => change({ group: event.target.value as GroupBy })}
        >
          {GROUPS.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
            </option>
          ))}
        </select>
        <span />
      </div>
      <div className="space-y-1 border-t border-line pt-2">
        <Toggle
          label="Show completed tasks"
          checked={options.showCompleted}
          onChange={(showCompleted) => change({ showCompleted })}
        />
        <Toggle
          label="Nest subtasks under their parents"
          checked={!options.flat}
          onChange={(nested) => change({ flat: !nested })}
        />
        <Toggle
          label="Compact rows"
          checked={options.compact}
          onChange={(compact) => change({ compact })}
        />
        {later && (
          <Toggle
            label="Show tasks starting later"
            checked={later.show}
            onChange={later.onChange}
          />
        )}
      </div>
    </div>
  );
}

function Direction({ sort, onFlip }: { sort: Sort | undefined; onFlip: () => void }) {
  const Icon = sort?.descending ? LuArrowDown : LuArrowUp;
  return (
    <button
      type="button"
      className="icon-button size-7 disabled:pointer-events-none disabled:opacity-35"
      disabled={!sort}
      aria-label={
        sort?.descending ? "Descending, switch to ascending" : "Ascending, switch to descending"
      }
      title={sort?.descending ? "Descending" : "Ascending"}
      onClick={onFlip}
    >
      <Icon aria-hidden size={15} />
    </button>
  );
}

function Toggle({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer items-center justify-between gap-3 rounded-md px-1 py-1 text-sm hover:bg-hover">
      {label}
      <input
        type="checkbox"
        className="size-4 accent-[var(--accent)]"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  );
}
