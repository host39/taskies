import type { Names } from "@web/views/autocomplete";
import {
  condition,
  FIELDS,
  type Field,
  fieldInfo,
  type Item,
  type Join,
  newGroup,
  newRule,
  type Query,
  type Rule,
  type RuleGroup,
  retarget,
  ruleError,
  type ValueKind,
} from "@web/views/builder";
import { useId } from "react";
import { LuBrackets, LuListPlus, LuPlus, LuX } from "react-icons/lu";

type FilterBuilderProps = {
  queries: Query[];
  onChange: (queries: Query[]) => void;
  names: Names;
};

/** The visual filter builder: rows of field, condition and value, groups, and several lists. */
export function FilterBuilder({ queries, onChange, names }: FilterBuilderProps) {
  const listsId = useId();
  const setQuery = (index: number, query: Query) =>
    onChange(queries.map((item, at) => (at === index ? query : item)));

  return (
    <div className="space-y-3">
      <Datalists id={listsId} names={names} />
      {queries.map((query, index) => (
        <fieldset
          // biome-ignore lint/suspicious/noArrayIndexKey: lists have no id; their position is their identity
          key={index}
          className="space-y-2 rounded-lg border border-line p-3"
        >
          <legend className="flex items-center gap-2 px-1 text-xs font-semibold text-muted">
            {queries.length > 1 ? `List ${index + 1}` : "Show tasks where"}
            {queries.length > 1 && (
              <button
                type="button"
                className="icon-button size-6 pointer-coarse:size-10"
                aria-label={`Remove list ${index + 1}`}
                onClick={() => onChange(queries.filter((_, at) => at !== index))}
              >
                <LuX aria-hidden size={13} />
              </button>
            )}
          </legend>
          <Items
            join={query.join}
            items={query.items}
            lists={listsId}
            onJoin={(join) => setQuery(index, { ...query, join })}
            onItems={(items) => setQuery(index, { ...query, items })}
          />
          <div className="flex flex-wrap gap-2 pt-1">
            <button
              type="button"
              className="chip"
              onClick={() => setQuery(index, { ...query, items: [...query.items, newRule()] })}
            >
              <LuPlus aria-hidden size={13} />
              Condition
            </button>
            <button
              type="button"
              className="chip"
              onClick={() => setQuery(index, { ...query, items: [...query.items, newGroup()] })}
            >
              <LuBrackets aria-hidden size={13} />
              Group
            </button>
          </div>
        </fieldset>
      ))}
      <button
        type="button"
        className="chip"
        onClick={() => onChange([...queries, { join: "and", items: [newRule()] }])}
      >
        <LuListPlus aria-hidden size={13} />
        Another list
      </button>
    </div>
  );
}

function Datalists({ id, names }: { id: string; names: Names }) {
  return (
    <>
      <datalist id={`${id}-project`}>
        {["Inbox", ...names.projects].map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
      <datalist id={`${id}-section`}>
        {[...new Set(names.sections)].map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
      <datalist id={`${id}-label`}>
        {names.labels.map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
      <datalist id={`${id}-date`}>
        {["today", "tomorrow", "yesterday", "+7 days", "-7 days", "-30 days"].map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
    </>
  );
}

type ItemsProps = {
  join: Join;
  items: Item[];
  lists: string;
  onJoin: (join: Join) => void;
  onItems: (items: Item[]) => void;
};

function Items({ join, items, lists, onJoin, onItems }: ItemsProps) {
  const set = (index: number, item: Item | null) =>
    onItems(
      item === null
        ? items.filter((_, at) => at !== index)
        : items.map((other, at) => (at === index ? item : other))
    );
  return (
    <ul className="space-y-1.5">
      {items.map((item, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: rows have no id; their position is their identity
        <li key={index}>
          {index > 0 && <JoinToggle join={join} onJoin={onJoin} />}
          {item.kind === "rule" ? (
            <RuleRow rule={item} lists={lists} onChange={(rule) => set(index, rule)} />
          ) : (
            <GroupBox group={item} lists={lists} onChange={(group) => set(index, group)} />
          )}
        </li>
      ))}
    </ul>
  );
}

function JoinToggle({ join, onJoin }: { join: Join; onJoin: (join: Join) => void }) {
  return (
    <fieldset className="my-1 flex items-center gap-2">
      <legend className="sr-only">Join rows with</legend>
      {(["and", "or"] as const).map((value) => (
        <button
          key={value}
          type="button"
          aria-pressed={join === value}
          className={`rounded px-2 py-0.5 text-[0.6875rem] font-bold uppercase tracking-wide transition-colors pointer-coarse:min-h-10 pointer-coarse:px-3 pointer-coarse:text-xs ${join === value ? "bg-active text-accent-text" : "text-faint hover:bg-hover hover:text-fg"}`}
          onClick={() => onJoin(value)}
        >
          {value}
        </button>
      ))}
    </fieldset>
  );
}

function NotToggle({
  negate,
  onChange,
  label,
}: {
  negate: boolean;
  onChange: (negate: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={negate}
      aria-label={label}
      title={negate ? "Not: matches tasks this does not match" : "Turn into NOT"}
      className={`h-8 shrink-0 rounded-md border px-2 text-[0.6875rem] font-bold uppercase tracking-wide transition-colors pointer-coarse:h-11 pointer-coarse:px-3 pointer-coarse:text-xs ${negate ? "border-accent bg-active text-accent-text" : "border-line text-faint hover:bg-hover hover:text-fg"}`}
      onClick={() => onChange(!negate)}
    >
      Not
    </button>
  );
}

function GroupBox({
  group,
  lists,
  onChange,
}: {
  group: RuleGroup;
  lists: string;
  onChange: (group: RuleGroup | null) => void;
}) {
  return (
    <div className="space-y-1.5 rounded-md border border-dashed border-line bg-hover/40 p-2">
      <div className="flex items-center gap-2">
        <NotToggle
          negate={group.negate}
          label="Not, for the whole group"
          onChange={(negate) => onChange({ ...group, negate })}
        />
        <span className="flex-1 text-xs font-semibold text-muted">Group</span>
        <button
          type="button"
          className="icon-button size-7 pointer-coarse:size-11"
          aria-label="Remove group"
          onClick={() => onChange(null)}
        >
          <LuX aria-hidden size={14} />
        </button>
      </div>
      <Items
        join={group.join}
        items={group.rules}
        lists={lists}
        onJoin={(join) => onChange({ ...group, join })}
        onItems={(items) => onChange({ ...group, rules: items as Rule[] })}
      />
      <button
        type="button"
        className="chip"
        onClick={() => onChange({ ...group, rules: [...group.rules, newRule()] })}
      >
        <LuPlus aria-hidden size={13} />
        Condition
      </button>
    </div>
  );
}

function RuleRow({
  rule,
  lists,
  onChange,
}: {
  rule: Rule;
  lists: string;
  onChange: (rule: Rule | null) => void;
}) {
  const ids = { field: useId(), op: useId(), value: useId() };
  const info = fieldInfo(rule.field);
  const kind = condition(rule.field, rule.op).value;
  const showOps = info.conditions.length > 1 || info.conditions[0]?.label;

  // The remove button keeps the first line's end; the fields wrap beside it on a narrow screen.
  return (
    <div className="flex items-start gap-1.5">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
        <NotToggle
          negate={rule.negate}
          label="Not"
          onChange={(negate) => onChange({ ...rule, negate })}
        />
        <label htmlFor={ids.field} className="sr-only">
          Field
        </label>
        <select
          id={ids.field}
          className="text-field h-8 w-auto py-0"
          value={rule.field}
          onChange={(event) => onChange(retarget(rule, event.target.value as Field))}
        >
          {FIELDS.map((item) => (
            <option key={item.field} value={item.field}>
              {item.label}
            </option>
          ))}
        </select>
        {showOps && (
          <>
            <label htmlFor={ids.op} className="sr-only">
              Condition
            </label>
            <select
              id={ids.op}
              className="text-field h-8 w-auto py-0"
              value={rule.op}
              onChange={(event) => onChange(retarget(rule, rule.field, event.target.value))}
            >
              {info.conditions.map((item) => (
                <option key={item.op} value={item.op}>
                  {item.label}
                </option>
              ))}
            </select>
          </>
        )}
        {kind !== "none" && (
          <ValueInput
            id={ids.value}
            kind={kind}
            rule={rule}
            lists={lists}
            onChange={(value) => onChange({ ...rule, value })}
          />
        )}
      </div>
      <button
        type="button"
        className="icon-button ml-auto size-7 pointer-coarse:size-11 md:self-center"
        aria-label="Remove condition"
        onClick={() => onChange(null)}
      >
        <LuX aria-hidden size={14} />
      </button>
    </div>
  );
}

const PLACEHOLDERS: Partial<Record<ValueKind, string>> = {
  date: "today, +3 days, 2026-12-24",
  text: "Words",
  days: "7",
};

const LISTED = new Set<ValueKind>(["project", "section", "label", "date"]);

function ValueInput({
  id,
  kind,
  rule,
  lists,
  onChange,
}: {
  id: string;
  kind: ValueKind;
  rule: Rule;
  lists: string;
  onChange: (value: string) => void;
}) {
  const error = ruleError(rule);
  return (
    <>
      <label htmlFor={id} className="sr-only">
        Value
      </label>
      {kind === "priority" ? (
        <select
          id={id}
          className="text-field h-8 w-auto py-0"
          value={rule.value}
          onChange={(event) => onChange(event.target.value)}
        >
          {[1, 2, 3, 4].map((level) => (
            <option key={level} value={String(level)}>
              {`Priority ${level}`}
            </option>
          ))}
        </select>
      ) : (
        <input
          id={id}
          type={kind === "days" ? "number" : "text"}
          min={kind === "days" ? 0 : undefined}
          list={LISTED.has(kind) ? `${lists}-${kind}` : undefined}
          placeholder={PLACEHOLDERS[kind] ?? "Name"}
          aria-invalid={error !== null}
          title={error ?? undefined}
          className={`text-field h-8 min-w-0 flex-1 basis-32 py-0 ${error && rule.value ? "border-overdue" : ""}`}
          value={rule.value}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
      {kind === "days" && <span className="text-sm text-muted">days</span>}
    </>
  );
}
