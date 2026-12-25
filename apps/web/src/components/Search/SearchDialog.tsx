import { useHelperReady } from "@web/assistant/hooks";
import { Chat } from "@web/components/Assistant/Chat";
import { Dialog } from "@web/components/Dialog/Dialog";
import { type Place, searchAll } from "@web/components/Search/results";
import { type SearchStart, useUi } from "@web/components/Shell/ui";
import { searchPath } from "@web/routes/path";
import { isMac, keyText } from "@web/shortcuts";
import type { Snapshot } from "@web/store/types";
import { colorHex } from "@web/views/colors";
import { dueLabel } from "@web/views/dates";
import { clearRecent, loadRecent, rememberSearch } from "@web/views/searches";
import { useWorkspaceState } from "@web/workspace/hooks";
import { type KeyboardEvent, type ReactNode, useId, useMemo, useState } from "react";
import type { IconType } from "react-icons";
import {
  LuArrowRight,
  LuCircleCheckBig,
  LuHash,
  LuHistory,
  LuListFilter,
  LuSearch,
  LuSparkles,
  LuTag,
} from "react-icons/lu";
import { useNavigate } from "react-router-dom";

type SearchDialogProps = {
  /** The tab to open on, or `null` when closed. */
  start: SearchStart | null;
  onStart: (start: SearchStart) => void;
  onClose: () => void;
  /** What the open page shows, for the helper. */
  view: (snapshot: Snapshot) => object | undefined;
};

/** Search (Ctrl K) and Ask AI (Ctrl J) in one dialog. Without a helper there is only search. */
export function SearchDialog({ start, onStart, onClose, view }: SearchDialogProps) {
  const helper = useHelperReady();
  const mac = isMac();
  const tab = helper && start?.tab === "ask" ? "ask" : "search";
  const id = useId();

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key !== "k" && !(key === "j" && helper)) return;
    event.preventDefault();
    onStart({ tab: key === "k" ? "search" : "ask" });
  };

  return (
    <Dialog
      open={start !== null}
      onClose={onClose}
      label={tab === "ask" ? "Ask AI" : "Search"}
      className="search-dialog"
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: Ctrl K and Ctrl J switch the tabs */}
      <div onKeyDown={onKeyDown} className="flex h-full min-h-0 flex-col">
        {helper && (
          <div role="tablist" aria-label="Search or Ask AI" className="tab-list px-4">
            {(["search", "ask"] as const).map((item) => (
              <button
                key={item}
                type="button"
                role="tab"
                id={`${id}-${item}`}
                aria-selected={tab === item}
                aria-controls={`${id}-panel`}
                className="tab"
                onClick={() => onStart({ tab: item })}
              >
                {item === "search" ? (
                  <LuSearch aria-hidden size={15} />
                ) : (
                  <LuSparkles aria-hidden size={15} />
                )}
                {item === "search" ? "Search" : "Ask AI"}
                <kbd className="kbd">{keyText(item === "search" ? "Ctrl+K" : "Ctrl+J", mac)}</kbd>
              </button>
            ))}
          </div>
        )}
        <div
          id={`${id}-panel`}
          {...(helper ? { role: "tabpanel", "aria-labelledby": `${id}-${tab}` } : {})}
          className="flex min-h-0 flex-1 flex-col"
        >
          {tab === "ask" ? (
            <div className="min-h-0 flex-1 px-4">
              <Chat draft={start ?? undefined} view={view} embedded />
            </div>
          ) : (
            <SearchPanel onClose={onClose} />
          )}
        </div>
      </div>
    </Dialog>
  );
}

const PLACE_ICON: Record<Place["kind"], IconType> = {
  Project: LuHash,
  Label: LuTag,
  Filter: LuListFilter,
};

type Choice = { key: string; content: ReactNode; onSelect: () => void };

/** The search field with its matches; the arrow keys pick one and Enter opens it. */
function SearchPanel({ onClose }: { onClose: () => void }) {
  const state = useWorkspaceState();
  const { today, openTask } = useUi();
  const navigate = useNavigate();
  const [text, setText] = useState("");
  const [recent, setRecent] = useState(loadRecent);
  const [at, setAt] = useState(0);
  const id = useId();
  const query = text.trim();
  const results = useMemo(() => searchAll(query, state, today), [query, state, today]);

  const go = (to: string) => {
    if (query) rememberSearch(query);
    onClose();
    navigate(to);
  };

  const row = (Icon: IconType, name: string, detail: string, color?: string) => (
    <>
      <Icon
        aria-hidden
        size={16}
        className="shrink-0 text-muted"
        style={color ? { color } : undefined}
      />
      <span className="min-w-0 flex-1 truncate">{name}</span>
      {detail && <span className="shrink-0 text-xs text-muted">{detail}</span>}
    </>
  );

  const tasks: Choice[] = results.tasks.map((task) => ({
    key: `task:${task.id}`,
    content: row(LuCircleCheckBig, task.title, task.due ? dueLabel(task.due, today) : ""),
    onSelect: () => {
      rememberSearch(query);
      onClose();
      openTask(task.id);
    },
  }));
  const places: Choice[] = results.places.map((place) => ({
    key: `${place.kind}:${place.id}`,
    content: row(PLACE_ICON[place.kind], place.name, place.kind, colorHex(place.color)),
    onSelect: () => go(place.to),
  }));
  const all: Choice[] = query
    ? [
        {
          key: "all",
          content: row(
            LuArrowRight,
            "Show All Results",
            `${results.total} ${results.total === 1 ? "Task" : "Tasks"}`
          ),
          onSelect: () => go(searchPath(query)),
        },
      ]
    : [];
  const searches: Choice[] = query
    ? []
    : recent.map((item) => ({
        key: `recent:${item}`,
        content: row(LuHistory, item, ""),
        onSelect: () => setText(item),
      }));
  const groups = [
    { title: "Tasks", choices: tasks },
    { title: "Projects, Labels and Filters", choices: places },
    { title: "Recent Searches", choices: searches },
    { title: "", choices: all },
  ].filter((group) => group.choices.length > 0);
  const choices = groups.flatMap((group) => group.choices);
  const active = choices[Math.min(at, choices.length - 1)];
  const optionId = (key: string) => `${id}-${key.replace(/[^\w-]/g, "-")}`;

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || choices.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = (choices.indexOf(active as Choice) + step + choices.length) % choices.length;
      setAt(next);
      document
        .getElementById(optionId(choices[next]?.key ?? ""))
        ?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter") {
      event.preventDefault();
      active?.onSelect();
    }
  };

  return (
    <>
      <div className="flex items-center gap-3 border-b border-line px-4">
        <LuSearch aria-hidden size={18} className="shrink-0 text-muted" />
        <input
          data-autofocus
          role="combobox"
          aria-label="Search"
          aria-expanded={choices.length > 0}
          aria-controls={`${id}-list`}
          aria-activedescendant={active ? optionId(active.key) : undefined}
          placeholder="Search"
          className="h-13 w-full bg-transparent text-base text-fg placeholder:text-muted focus-visible:outline-none"
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setAt(0);
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      <div
        id={`${id}-list`}
        role="listbox"
        aria-label="Search Results"
        className="min-h-0 flex-1 overflow-y-auto p-2"
      >
        {groups.map((group) => (
          // biome-ignore lint/a11y/useSemanticElements: a group of options, not a form fieldset
          <div key={group.title} role="group" aria-label={group.title || "More"} className="pb-1">
            {group.title && (
              <div className="flex items-center justify-between px-2 pt-2 pb-1 text-xs font-semibold text-muted">
                <span aria-hidden>{group.title}</span>
                {group.choices === searches && (
                  <button
                    type="button"
                    className="hover:text-fg"
                    onClick={() => {
                      clearRecent();
                      setRecent([]);
                    }}
                  >
                    Clear
                  </button>
                )}
              </div>
            )}
            {group.choices.map((choice) => (
              // biome-ignore lint/a11y/useKeyWithClickEvents: the field handles the arrow keys and Enter
              // biome-ignore lint/a11y/useFocusableInteractive: focus stays in the field (aria-activedescendant)
              <div
                key={choice.key}
                id={optionId(choice.key)}
                role="option"
                aria-selected={choice === active}
                className="search-option"
                onPointerMove={() => setAt(choices.indexOf(choice))}
                onClick={choice.onSelect}
              >
                {choice.content}
              </div>
            ))}
          </div>
        ))}
      </div>
    </>
  );
}
