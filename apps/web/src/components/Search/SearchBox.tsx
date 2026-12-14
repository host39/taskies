import { searchPath } from "@web/routes/path";
import { clearRecent, loadRecent, rememberSearch } from "@web/views/searches";
import { type FormEvent, type Ref, useEffect, useId, useState } from "react";
import { LuHistory, LuSearch } from "react-icons/lu";
import { useLocation, useNavigate } from "react-router-dom";

type SearchBoxProps = {
  /** The input, so `/` can focus it from anywhere. */
  ref?: Ref<HTMLInputElement>;
  /** The phone search page's box: full width, touch sized, focused on open. */
  large?: boolean;
};

/** The search box in the top bar: Enter opens the search page; focus lists recent searches. */
export function SearchBox({ ref, large = false }: SearchBoxProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const listId = useId();
  const current =
    location.pathname === "/search" ? (new URLSearchParams(location.search).get("q") ?? "") : "";
  const [text, setText] = useState(current);
  const [open, setOpen] = useState(false);
  const [recent, setRecent] = useState<string[]>([]);

  // Show the page's query in the box, and clear it after leaving the search page.
  useEffect(() => setText(current), [current]);

  const go = (query: string) => {
    const trimmed = query.trim();
    if (trimmed) setRecent(rememberSearch(trimmed));
    setOpen(false);
    navigate(searchPath(trimmed));
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    go(text);
  };

  const shown = open
    ? recent.filter((item) => item.toLowerCase().includes(text.trim().toLowerCase()))
    : [];

  return (
    <search className={`relative w-full ${large ? "" : "max-w-72"}`}>
      <form onSubmit={submit}>
        <LuSearch
          aria-hidden
          size={large ? 18 : 15}
          className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-faint"
        />
        <input
          ref={ref}
          type="search"
          aria-label="Search tasks"
          placeholder="Search"
          // biome-ignore lint/a11y/noAutofocus: the phone search page exists to type a query
          autoFocus={large && !current}
          className={`text-field rounded-full bg-hover pr-8 focus:bg-canvas ${large ? "h-12 pl-10 text-base" : "h-8 py-1 pl-8"}`}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onFocus={() => {
            setRecent(loadRecent());
            setOpen(true);
          }}
          onBlur={() => setOpen(false)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              setOpen(false);
              event.currentTarget.blur();
            }
          }}
        />
        <kbd className="kbd pointer-events-none absolute top-1/2 right-2 hidden -translate-y-1/2 py-0 md:inline-flex">
          /
        </kbd>
        {shown.length > 0 && (
          <ul
            id={listId}
            aria-label="Recent searches"
            className="absolute inset-x-0 top-full z-30 mt-1 rounded-lg border border-line bg-raised py-1 text-sm shadow-lg"
          >
            <li className="flex items-center justify-between px-3 pt-1 pb-0.5 text-xs font-semibold text-muted">
              <span aria-hidden>Recent Searches</span>
              <button
                type="button"
                tabIndex={-1}
                className="text-accent-text hover:underline"
                onMouseDown={(event) => {
                  event.preventDefault();
                  clearRecent();
                  setRecent([]);
                }}
              >
                Clear
              </button>
            </li>
            {shown.map((item) => (
              <li key={item}>
                <button
                  type="button"
                  tabIndex={-1}
                  className="menu-item"
                  onMouseDown={(event) => {
                    event.preventDefault();
                    setText(item);
                    go(item);
                  }}
                >
                  <LuHistory aria-hidden size={14} className="text-muted" />
                  <span className="truncate">{item}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </form>
    </search>
  );
}
