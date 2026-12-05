import type { Columns, GroupBy, Layout, Sort, SortKey } from "@taskies/wasm";
import { Popover } from "@web/components/Popover/Popover";
import type { ViewSettings } from "@web/components/View/useViewOptions";
import { boardOptions, COLUMN_KINDS, columnKinds, hasBoard } from "@web/views/board";
import { GROUPS, SORT_KEYS, sameOptions } from "@web/views/options";
import { useId } from "react";
import { LuArrowDown, LuArrowUp, LuSlidersHorizontal } from "react-icons/lu";

type ViewOptionsMenuProps = {
  settings: ViewSettings;
  /** What no sort means in this view ("Manual" in projects, "Default" elsewhere). */
  natural?: string;
  /** Offers "Show later tasks": tasks that start later (Inbox, projects and labels). */
  later?: { show: boolean; onChange: (show: boolean) => void };
  /** The view id: views that can be boards offer List or Board and the board's columns. */
  view?: string;
};

/** The "View" button and its options: sort, then-by sort, group, and what rows show. */
export function ViewOptionsMenu({
  settings,
  natural = "Default",
  later,
  view,
}: ViewOptionsMenuProps) {
  const { options } = settings;
  const changed = !sameOptions(options, settings.defaults) || later?.show === true;
  return (
    <Popover
      label="View options"
      className="w-[min(20rem,calc(100vw-1rem))]"
      trigger={(props) => (
        <button
          type="button"
          className={`header-button shrink-0 ${changed ? "text-accent-text" : ""}`}
          {...props}
        >
          <LuSlidersHorizontal aria-hidden size={14} />
          View
        </button>
      )}
    >
      {() => <Options settings={settings} natural={natural} later={later} view={view} />}
    </Popover>
  );
}

function Options({
  settings,
  natural,
  later,
  view,
}: Pick<ViewOptionsMenuProps, "settings" | "later" | "view"> & { natural: string }) {
  const { options, change, reset } = settings;
  const ids = { sort: useId(), next: useId(), group: useId(), columns: useId() };
  const boardable = view !== undefined && hasBoard(view);
  const board = boardable ? boardOptions(view, options) : null;
  const isBoard = boardable && options.layout === "board";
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
    <div className="space-y-3 p-3 max-md:space-y-4 max-md:px-5 max-md:pb-4">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-bold max-md:text-lg">View</h2>
        <button
          type="button"
          className="header-button px-1.5 py-0.5"
          onClick={() => {
            reset();
            later?.onChange(false);
          }}
        >
          Reset
        </button>
      </div>
      {board && view && (
        <fieldset className="grid grid-cols-2 gap-1 rounded-md bg-hover p-0.5 text-sm max-md:text-base">
          <legend className="sr-only">Layout</legend>
          {LAYOUTS.map((item) => (
            <label
              key={item.value}
              className={`flex cursor-pointer items-center justify-center rounded px-2 py-1 font-semibold has-[:focus-visible]:outline-2 max-md:min-h-11 ${(options.layout ?? "list") === item.value ? "bg-canvas text-fg shadow-xs" : "text-muted"}`}
            >
              <input
                type="radio"
                name="layout"
                className="sr-only"
                value={item.value}
                checked={(options.layout ?? "list") === item.value}
                onChange={() => change({ layout: item.value, board })}
              />
              {item.label}
            </label>
          ))}
        </fieldset>
      )}
      <div className="grid grid-cols-[5rem_1fr_auto] items-center gap-x-2 gap-y-2 text-sm max-md:grid-cols-[6rem_1fr_auto] max-md:text-base">
        <label htmlFor={ids.sort} className="text-muted">
          Sort by
        </label>
        <select
          id={ids.sort}
          data-autofocus
          className="text-field py-1 max-md:h-12 max-md:rounded-xl"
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
          className="text-field py-1 max-md:h-12 max-md:rounded-xl"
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
        {isBoard && board && view ? (
          <>
            <label htmlFor={ids.columns} className="text-muted">
              Columns
            </label>
            <select
              id={ids.columns}
              className="text-field py-1 max-md:h-12 max-md:rounded-xl"
              value={board.columns}
              onChange={(event) =>
                change({ board: { columns: event.target.value as Columns, collapsed: [] } })
              }
            >
              {COLUMN_KINDS.filter((item) => columnKinds(view).includes(item.value)).map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </>
        ) : (
          <>
            <label htmlFor={ids.group} className="text-muted">
              Group by
            </label>
            <select
              id={ids.group}
              className="text-field py-1 max-md:h-12 max-md:rounded-xl"
              value={options.group}
              onChange={(event) => change({ group: event.target.value as GroupBy })}
            >
              {GROUPS.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </>
        )}
        <span />
      </div>
      <div className="border-t border-line pt-1">
        <Toggle
          label="Show completed"
          checked={options.showCompleted}
          onChange={(showCompleted) => change({ showCompleted })}
        />
        <Toggle
          label="Nest subtasks"
          checked={!options.flat}
          onChange={(nested) => change({ flat: !nested })}
        />
        <Toggle
          label="Compact rows"
          checked={options.compact}
          onChange={(compact) => change({ compact })}
        />
        {later && (
          <Toggle label="Show later tasks" checked={later.show} onChange={later.onChange} />
        )}
      </div>
    </div>
  );
}

const LAYOUTS: readonly { value: Layout; label: string }[] = [
  { value: "list", label: "List" },
  { value: "board", label: "Board" },
];

function Direction({ sort, onFlip }: { sort: Sort | undefined; onFlip: () => void }) {
  const Icon = sort?.descending ? LuArrowDown : LuArrowUp;
  return (
    <button
      type="button"
      className="icon-button size-7 disabled:pointer-events-none disabled:opacity-35 pointer-coarse:size-11"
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
    <label className="switch-row cursor-pointer rounded-md px-1 hover:bg-hover max-md:hover:bg-transparent">
      {label}
      <input
        type="checkbox"
        role="switch"
        className="pref-switch small-switch"
        checked={checked}
        aria-checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  );
}
