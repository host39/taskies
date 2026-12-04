import { accept, type Completion, complete, type Names } from "@web/views/autocomplete";
import { type KeyboardEvent, useId, useRef, useState } from "react";

const STEPS: Record<string, number> = { ArrowDown: 1, ArrowUp: -1 };

export type QueryError = { message: string; start: number; end: number };

type QueryInputProps = {
  id: string;
  value: string;
  onChange: (value: string) => void;
  names: Names;
  /** The syntax error to underline, from `parseFilter`. */
  error: QueryError | null;
  /** Names that match nothing yet, from `checkFilter`. */
  warnings: string[];
};

/**
 * The filter query box: monospace text with the syntax error underlined in place, the error and
 * warnings below, and suggestions for `#project`, `/section`, `@label` and keywords.
 */
export function QueryInput({ id, value, onChange, names, error, warnings }: QueryInputProps) {
  const field = useRef<HTMLTextAreaElement>(null);
  const listId = useId();
  const errorId = useId();
  const [caret, setCaret] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const completion: Completion | null =
    caret === null || dismissed ? null : complete(value, caret, names);
  const items = completion?.items ?? [];
  const current = Math.min(active, Math.max(items.length - 1, 0));

  const track = () => setCaret(field.current?.selectionStart ?? null);

  const pick = (index: number) => {
    const item = items[index];
    if (!completion || !item) return;
    const next = accept(value, completion, item);
    onChange(next.query);
    setActive(0);
    requestAnimationFrame(() => {
      field.current?.focus();
      field.current?.setSelectionRange(next.caret, next.caret);
      setCaret(next.caret);
    });
  };

  /** Moves through, picks, or closes the suggestions; `true` when the key was used. */
  const suggest = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    const step = STEPS[event.key];
    if (step) {
      setActive((current + step + items.length) % items.length);
    } else if (event.key === "Enter" || event.key === "Tab") {
      pick(current);
    } else if (event.key === "Escape") {
      // Close the suggestions, not the dialog.
      setDismissed(true);
    } else {
      return false;
    }
    event.preventDefault();
    return true;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (items.length && suggest(event)) return;
    if (event.key === "Enter") {
      event.preventDefault();
      event.currentTarget.form?.requestSubmit();
    }
  };

  const span = error
    ? { start: Math.min(error.start, value.length), end: Math.min(error.end, value.length) }
    : null;

  return (
    <div>
      <div className="relative">
        <textarea
          ref={field}
          id={id}
          rows={1}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={items.length > 0}
          aria-controls={listId}
          aria-activedescendant={items.length ? `${listId}-${current}` : undefined}
          aria-invalid={error !== null}
          aria-describedby={errorId}
          spellCheck={false}
          autoComplete="off"
          placeholder="(today | overdue) & #Work"
          className="text-field field-sizing-content min-h-10 resize-none font-mono leading-6 break-all"
          value={value}
          onChange={(event) => {
            onChange(event.target.value.replace(/\n/g, " "));
            setCaret(event.target.selectionStart);
            setDismissed(false);
            setActive(0);
          }}
          onSelect={track}
          onClick={track}
          onBlur={() => setTimeout(() => setCaret(null), 120)}
          onKeyDown={onKeyDown}
        />
        {span && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-0 overflow-hidden rounded-md border border-transparent px-3 py-2 font-mono text-sm leading-6 break-all whitespace-pre-wrap text-transparent"
          >
            {value.slice(0, span.start)}
            {span.end > span.start ? (
              <span className="query-error">{value.slice(span.start, span.end)}</span>
            ) : (
              <span className="query-error-point" />
            )}
            {value.slice(span.end)}
          </div>
        )}
      </div>
      {items.length > 0 && (
        <div
          id={listId}
          role="listbox"
          aria-label="Suggestions"
          className="mt-1 max-h-56 overflow-y-auto rounded-md border border-line bg-raised py-1 text-sm shadow-md"
        >
          {items.map((item, index) => (
            <div
              key={item.insert}
              tabIndex={-1}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === current}
              className={`flex cursor-pointer items-baseline justify-between gap-3 px-3 py-1 ${index === current ? "bg-hover" : ""}`}
              onMouseDown={(event) => {
                event.preventDefault();
                pick(index);
              }}
              onMouseEnter={() => setActive(index)}
            >
              <span className="font-mono">{item.label}</span>
              <span className="text-xs text-muted">{item.detail}</span>
            </div>
          ))}
        </div>
      )}
      <div id={errorId} aria-live="polite" className="mt-1 space-y-0.5 text-xs">
        {error && <p className="text-overdue">{error.message}</p>}
        {!error && warnings.length > 0 && <p className="text-muted">{warnings.join(" ")}</p>}
      </div>
    </div>
  );
}
