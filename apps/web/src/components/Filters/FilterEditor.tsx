import {
  checkFilter,
  type Filter,
  FilterSyntaxError,
  fieldLimits,
  parseFilter,
  printFilter,
  type SavedFilter,
} from "@taskies/wasm";
import { Dialog } from "@web/components/Dialog/Dialog";
import { FilterBuilder } from "@web/components/Filters/FilterBuilder";
import { type QueryError, QueryInput } from "@web/components/Filters/QueryInput";
import { type FilterDraft, message } from "@web/components/Shell/ui";
import { filterPath } from "@web/routes/path";
import type { Names } from "@web/views/autocomplete";
import { errors, newRule, type Query, toBuilder, toFilters } from "@web/views/builder";
import { COLORS, DEFAULT_COLOR } from "@web/views/colors";
import { maxInputCodeUnits } from "@web/views/fields";
import { filterInput } from "@web/views/filters";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { type FormEvent, useId, useMemo, useState } from "react";
import { LuCheck, LuCode, LuLayoutList, LuStar, LuX } from "react-icons/lu";
import { useNavigate } from "react-router-dom";

type FilterEditorProps = {
  /** What the editor opens with; `null` when closed. */
  draft: FilterDraft | null;
  onClose: () => void;
};

/** Adds or edits a saved filter: name, colour, favourite, and the query as text or rows. */
export function FilterEditor({ draft, onClose }: FilterEditorProps) {
  return (
    <Dialog
      open={draft !== null}
      onClose={onClose}
      label={draft?.id ? "Edit filter" : "Add filter"}
      className="md:mt-[8vh] md:w-[min(40rem,calc(100vw-2rem))]"
    >
      {draft && <Editor draft={draft} onClose={onClose} />}
    </Dialog>
  );
}

type Parsed = { filters: Filter[]; error: null } | { filters: null; error: QueryError };

function parse(query: string): Parsed {
  if (!query.trim())
    return { filters: null, error: { message: "Enter a query", start: 0, end: 0 } };
  try {
    return { filters: parseFilter(query), error: null };
  } catch (error) {
    if (error instanceof FilterSyntaxError) {
      return {
        filters: null,
        error: { message: error.message, start: error.start, end: error.end },
      };
    }
    return { filters: null, error: { message: message(error), start: 0, end: query.length } };
  }
}

/** What the editor starts with: the saved filter's fields, or the draft's. */
function fields(draft: FilterDraft, existing: SavedFilter | undefined) {
  return {
    name: existing?.name ?? draft.name ?? "",
    query: existing?.query ?? draft.query ?? "",
    color: existing?.color ?? "",
    favorite: existing?.favorite ?? false,
  };
}

const HEADINGS = { query: "Query", builder: "Conditions" };

const CHOICES = [{ name: "", label: "Default", hex: DEFAULT_COLOR }, ...COLORS];

function Editor({ draft, onClose }: { draft: FilterDraft; onClose: () => void }) {
  const workspace = useWorkspace();
  const navigate = useNavigate();
  const existing = draft.id ? workspace.savedFilter(draft.id) : undefined;
  const [start] = useState(() => fields(draft, existing));
  const [name, setName] = useState(start.name);
  const [query, setQuery] = useState(start.query);
  const [color, setColor] = useState(start.color);
  const [favorite, setFavorite] = useState(start.favorite);
  const [mode, setMode] = useState<Mode>("query");
  const [builder, setBuilder] = useState<Query[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const queryId = useId();
  const names = useNames();
  const parsed = useMemo(() => parse(query), [query]);
  const warnings = useWarnings(parsed);
  const unfinished = builder && mode === "builder" ? errors(builder) : [];

  const toBuilderMode = () => {
    setMode("builder");
    if (!query.trim()) {
      changeBuilder([{ join: "and", items: [newRule()] }]);
      return;
    }
    setBuilder(parsed.filters ? toBuilder(parsed.filters) : null);
  };

  const changeBuilder = (queries: Query[]) => {
    setBuilder(queries);
    if (errors(queries).length === 0) setQuery(printFilter(toFilters(queries)));
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (!name.trim() || parsed.error || unfinished.length) return;
    const input = { name: name.trim(), query, color, favorite };
    try {
      const saved = existing
        ? await workspace.updateFilter(existing.id, filterInput(existing, input))
        : await workspace.addFilter(input);
      onClose();
      navigate(filterPath(saved.id));
    } catch (error) {
      setFailure(message(error));
    }
  };

  const canSave = name.trim() !== "" && parsed.error === null && unfinished.length === 0;

  return (
    <form onSubmit={submit} className="flex max-h-[84dvh] flex-col">
      <div className="flex items-center justify-between border-b border-line px-5 py-3">
        <h2 className="text-base font-bold">{existing ? "Edit filter" : "Add filter"}</h2>
        <button type="button" className="icon-button" aria-label="Close" onClick={onClose}>
          <LuX aria-hidden size={18} />
        </button>
      </div>
      <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
        <NameField
          name={name}
          favorite={favorite}
          missing={touched && !name.trim()}
          onName={setName}
          onFavorite={setFavorite}
        />

        <ColorChoices value={color} onChange={setColor} />

        <div>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <label htmlFor={queryId} className="field-label mb-0">
              {HEADINGS[mode]}
            </label>
            <ModeToggle mode={mode} onQuery={() => setMode("query")} onBuilder={toBuilderMode} />
          </div>
          {mode === "query" ? (
            <>
              <QueryInput
                id={queryId}
                value={query}
                onChange={(value) => {
                  setQuery(value);
                  setFailure(null);
                }}
                names={names}
                error={query.trim() || touched ? parsed.error : null}
                warnings={warnings}
              />
              <p className="mt-2 text-xs text-faint">
                Combine with <code className="font-mono">&amp;</code>,{" "}
                <code className="font-mono">|</code>, <code className="font-mono">!</code> and
                brackets; a comma starts another list.
              </p>
            </>
          ) : (
            <BuilderView
              builder={builder}
              query={query}
              broken={parsed.error !== null}
              unfinished={unfinished}
              warnings={warnings}
              names={names}
              onChange={changeBuilder}
            />
          )}
        </div>
        {failure && (
          <p role="alert" className="text-sm text-overdue">
            {failure}
          </p>
        )}
      </div>
      <div className="sheet-actions border-t border-line px-5 py-3">
        <button type="button" className="secondary-button" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" className="primary-button" disabled={!canSave && touched}>
          {existing ? "Save" : "Add filter"}
        </button>
      </div>
    </form>
  );
}

function ColorChoices({ value, onChange }: { value: string; onChange: (color: string) => void }) {
  return (
    <fieldset>
      <legend className="field-label">Colour</legend>
      <div className="flex flex-wrap gap-1.5 pointer-coarse:gap-2">
        {CHOICES.map((choice) => {
          const checked = choice.name === value;
          return (
            <button
              key={choice.name || "default"}
              type="button"
              aria-pressed={checked}
              aria-label={choice.label}
              title={choice.label}
              className={`inline-flex size-7 items-center justify-center rounded-full ring-offset-2 pointer-coarse:size-10 ring-offset-raised transition ${checked ? "ring-2 ring-fg" : "hover:scale-110"}`}
              style={{ background: choice.hex }}
              onClick={() => onChange(choice.name)}
            >
              {checked && <LuCheck aria-hidden size={14} className="text-white" />}
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}

type Mode = "query" | "builder";

function ModeToggle({
  mode,
  onQuery,
  onBuilder,
}: {
  mode: Mode;
  onQuery: () => void;
  onBuilder: () => void;
}) {
  const tab = (on: boolean) =>
    `inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs font-semibold pointer-coarse:min-h-10 pointer-coarse:px-3 pointer-coarse:text-sm ${on ? "bg-active text-accent-text" : "text-muted hover:text-fg"}`;
  return (
    <fieldset className="inline-flex rounded-md border border-line p-0.5">
      <legend className="sr-only">Edit as</legend>
      <button
        type="button"
        aria-pressed={mode === "query"}
        className={tab(mode === "query")}
        onClick={onQuery}
      >
        <LuCode aria-hidden size={13} />
        Query
      </button>
      <button
        type="button"
        aria-pressed={mode === "builder"}
        className={tab(mode === "builder")}
        onClick={onBuilder}
      >
        <LuLayoutList aria-hidden size={13} />
        Builder
      </button>
    </fieldset>
  );
}

function NameField({
  name,
  favorite,
  missing,
  onName,
  onFavorite,
}: {
  name: string;
  favorite: boolean;
  missing: boolean;
  onName: (name: string) => void;
  onFavorite: (favorite: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
      <div>
        <label htmlFor={id} className="field-label">
          Name
        </label>
        <input
          id={id}
          data-autofocus
          className="text-field"
          value={name}
          maxLength={maxInputCodeUnits(fieldLimits().title)}
          placeholder="Urgent work"
          aria-invalid={missing}
          onChange={(event) => onName(event.target.value)}
        />
        {missing && <p className="mt-1 text-xs text-overdue">Give the filter a name</p>}
      </div>
      <label className="switch-row cursor-pointer self-end md:pb-1">
        <span className="flex items-center gap-2 max-md:gap-3">
          <LuStar
            aria-hidden
            size={16}
            className={favorite ? "text-[#e6b800]" : "text-muted"}
            fill={favorite ? "currentColor" : "none"}
          />
          Favourite
        </span>
        <input
          type="checkbox"
          role="switch"
          className="pref-switch small-switch"
          checked={favorite}
          aria-checked={favorite}
          onChange={(event) => onFavorite(event.target.checked)}
        />
      </label>
    </div>
  );
}

type BuilderViewProps = {
  /** The rows, or `null` when the query cannot be shown as rows. */
  builder: Query[] | null;
  query: string;
  /** The query does not parse. */
  broken: boolean;
  unfinished: string[];
  warnings: string[];
  names: Names;
  onChange: (queries: Query[]) => void;
};

/** The builder with the query it prints, or the query read-only when rows cannot show it. */
function BuilderView({
  builder,
  query,
  broken,
  unfinished,
  warnings,
  names,
  onChange,
}: BuilderViewProps) {
  if (!builder) {
    return (
      <div className="space-y-2">
        <p className="rounded-md bg-hover px-3 py-2 text-sm text-muted">
          {broken
            ? "Fix the query before switching to the builder."
            : "This query is too complex for the builder, which shows one level of groups. Edit it as a query."}
        </p>
        <pre className="overflow-x-auto rounded-md border border-line px-3 py-2 font-mono text-sm whitespace-pre-wrap break-all text-muted">
          {query}
        </pre>
      </div>
    );
  }
  return (
    <>
      <FilterBuilder queries={builder} onChange={onChange} names={names} />
      <div className="mt-3">
        <span className="field-label">As a query</span>
        <pre className="overflow-x-auto rounded-md bg-hover px-3 py-2 font-mono text-sm whitespace-pre-wrap break-all">
          {unfinished.length ? <span className="text-muted">{unfinished[0]}</span> : query}
        </pre>
        {warnings.length > 0 && <p className="mt-1 text-xs text-muted">{warnings.join(" ")}</p>}
      </div>
    </>
  );
}

/** The project, section and label names the query box suggests. */
function useNames(): Names {
  const { projects, sections, labels } = useWorkspaceState();
  return useMemo(
    () => ({
      projects: projects.filter((project) => !project.inbox).map((project) => project.name),
      sections: sections.map((section) => section.name),
      labels: labels.map((label) => label.name),
    }),
    [projects, sections, labels]
  );
}

/** What `checkFilter` says about names in the query that match nothing. */
function useWarnings(parsed: Parsed): string[] {
  const { projects, sections, labels } = useWorkspaceState();
  return useMemo(() => {
    if (!parsed.filters) return [];
    const data = { projects, sections, labels, tasks: [] };
    return checkFilter(parsed.filters, data).map((warning) => warning.message);
  }, [parsed, projects, sections, labels]);
}
