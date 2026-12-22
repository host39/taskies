import { useHelperReady } from "@web/assistant/hooks";
import { useUi } from "@web/components/Shell/ui";
import { projectOptions } from "@web/views/projects";
import { PRIORITY_CHOICES, type Scope } from "@web/views/scope";
import { useWorkspaceState } from "@web/workspace/hooks";
import { LuListFilter, LuSparkles, LuX } from "react-icons/lu";

type FilterBarProps = {
  scope: Scope;
  onChange: (scope: Scope) => void;
  /** The chips that make sense here: a project's page has no project chip. */
  fields?: readonly ("project" | "label" | "priority")[];
};

const ALL = ["project", "label", "priority"] as const;

/** The bar above a list: a chip for each thing that narrows it, and the AI helper. */
export function FilterBar({ scope, onChange, fields = ALL }: FilterBarProps) {
  const { projects, labels } = useWorkspaceState();
  const { openSearch } = useUi();
  const helper = useHelperReady();
  const set = (patch: Partial<Scope>) => onChange({ ...scope, ...patch });
  return (
    // biome-ignore lint/a11y/useSemanticElements: a bar of filters, not a form
    <div role="group" aria-label="Filters" className="filter-bar">
      <LuListFilter aria-hidden size={15} className="shrink-0 text-muted" />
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
      {helper && (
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
