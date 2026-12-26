import type { Account } from "@taskies/wasm";
import { useHelperReady } from "@web/assistant/hooks";
import { useFilterDetails } from "@web/assistant/view";
import { useUi } from "@web/components/Shell/ui";
import { useSync, useSyncState } from "@web/sync/hooks";
import { host } from "@web/sync/signin";
import { projectOptions } from "@web/views/projects";
import { PRIORITY_CHOICES, type Scope } from "@web/views/scope";
import { useWorkspaceState } from "@web/workspace/hooks";
import { LuListFilter, LuSparkles, LuX } from "react-icons/lu";

type FilterBarProps = {
  scope: Scope;
  onChange: (scope: Scope) => void;
  /** The chips that make sense here: a project's page has no project chip. */
  fields?: readonly ("source" | "project" | "label" | "priority")[];
  /** Search already has its own view options and helper entry point. */
  showViewControls?: boolean;
};

const ALL = ["source", "project", "label", "priority"] as const;
const ACCOUNT_PREFIX = "account:";

/** The bar above a list: a chip for each thing that narrows it, and the AI helper. */
export function FilterBar({
  scope,
  onChange,
  fields = ALL,
  showViewControls = true,
}: FilterBarProps) {
  const { projects, labels } = useWorkspaceState();
  const { accounts } = useSyncState();
  const sync = useSync();
  const { openSearch } = useUi();
  useFilterDetails(scope);
  const helper = useHelperReady();
  const { accountId } = scope;
  const source = accountId === null ? "local" : accountId ? ACCOUNT_PREFIX + accountId : "";
  const set = (patch: Partial<Scope>) => onChange({ ...scope, ...patch });
  return (
    // biome-ignore lint/a11y/useSemanticElements: a bar of filters, not a form
    <div role="group" aria-label="Filters" className="filter-bar">
      <LuListFilter aria-hidden size={15} className="shrink-0 text-muted" />
      {fields.includes("source") && accounts.length > 0 && (
        <Chip
          label="Source"
          value={source}
          neutral=""
          options={sourceOptions(accounts, (id) => sync?.identityName(id))}
          onChange={(value) =>
            set({
              accountId: value === "local" ? null : value.slice(ACCOUNT_PREFIX.length) || undefined,
            })
          }
        />
      )}
      {fields.includes("project") && (
        <Chip
          label="Project"
          value={scope.projectId}
          neutral=""
          options={[
            { value: "", label: "Any" },
            ...projectOptions(projects).map(({ id, name }) => ({ value: id, label: name })),
          ]}
          onChange={(projectId) => set({ projectId })}
        />
      )}
      {fields.includes("label") && labels.length > 0 && (
        <Chip
          label="Label"
          value={scope.labelId}
          neutral=""
          options={[
            { value: "", label: "Any" },
            ...labels.map(({ id, name }) => ({ value: id, label: name })),
          ]}
          onChange={(labelId) => set({ labelId })}
        />
      )}
      {fields.includes("priority") && (
        <Chip
          label="Priority"
          value={String(scope.priority)}
          neutral="4"
          options={PRIORITY_CHOICES.map(({ value, label }) => ({ value: String(value), label }))}
          onChange={(priority) => set({ priority: Number(priority) })}
        />
      )}
      {showViewControls && (
        <Chip
          label="Show"
          value={scope.completed ? "all" : "open"}
          neutral="open"
          options={[
            { value: "open", label: "Open" },
            { value: "all", label: "Open and Completed" },
          ]}
          onChange={(show) => set({ completed: show === "all" })}
        />
      )}
      {showViewControls && helper && (
        <button
          type="button"
          className="outline-button sticky right-0 ml-auto h-7 px-2.5 text-xs text-accent-text"
          aria-label="Ask AI"
          title="Ask AI"
          onClick={() => openSearch({ tab: "ask" })}
        >
          <LuSparkles aria-hidden size={14} />
          AI
        </button>
      )}
    </div>
  );
}

function sourceOptions(accounts: Account[], identityName: (id: string) => string | undefined) {
  const options = [
    { value: "", label: "Any" },
    { value: "local", label: "Local" },
  ];
  const names = new Map(options.map(({ label }) => [label, 1]));
  for (const { name } of accounts) names.set(name, (names.get(name) ?? 0) + 1);
  const used = new Set(options.map(({ label }) => label));

  for (const { id, name, username, url } of accounts) {
    const identity = identityName(id) || username;
    const base =
      names.get(name) === 1 ? name : [name, identity, host(url)].filter(Boolean).join(" · ");
    let label = base;
    for (let index = 2; used.has(label); index++) label = `${base} (${index})`;
    used.add(label);
    options.push({ value: ACCOUNT_PREFIX + id, label });
  }
  return options;
}

type ChipProps = {
  label: string;
  value: string;
  /** The value that filters nothing; any other shows a button that goes back to it. */
  neutral: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
};

/** A native select drawn as "Project Any": it opens the platform's own list. */
function Chip({ label, value, neutral, options, onChange }: ChipProps) {
  const text = options.find((option) => option.value === value)?.label.trim() ?? "Any";
  return (
    <span className="filter-chip" data-active={value !== neutral || undefined}>
      <span aria-hidden className="pointer-events-none flex items-center gap-1">
        <span className="text-muted">{label}</span>
        <span className="max-w-32 truncate font-medium">{text}</span>
      </span>
      <select
        aria-label={label}
        className="absolute inset-0 cursor-pointer appearance-none opacity-0"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      {value !== neutral && (
        <button
          type="button"
          className="relative inline-flex size-5 items-center justify-center rounded-full text-muted hover:text-fg pointer-coarse:size-8"
          aria-label={`Clear ${label}`}
          onClick={() => onChange(neutral)}
        >
          <LuX aria-hidden size={12} />
        </button>
      )}
    </span>
  );
}
