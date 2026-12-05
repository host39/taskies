import { Popover } from "@web/components/Popover/Popover";
import { type CalendarFilter, NO_FILTER } from "@web/views/calendar";
import { projectOptions } from "@web/views/projects";
import { useWorkspaceState } from "@web/workspace/hooks";
import { useId } from "react";
import { LuSlidersHorizontal } from "react-icons/lu";

const PRIORITY_CHOICES = [
  { value: 4, label: "Any priority" },
  { value: 1, label: "Priority 1" },
  { value: 2, label: "Priority 2 and up" },
  { value: 3, label: "Priority 3 and up" },
];

type CalendarFiltersProps = {
  filter: CalendarFilter;
  onChange: (filter: CalendarFilter) => void;
};

/** The "Filter" button: show completed, and filter by project, label and priority. */
export function CalendarFilters({ filter, onChange }: CalendarFiltersProps) {
  const changed = JSON.stringify(filter) !== JSON.stringify(NO_FILTER);
  return (
    <Popover
      label="Calendar filters"
      className="w-[min(20rem,calc(100vw-1rem))]"
      trigger={(props) => (
        <button
          type="button"
          className={`header-button ${changed ? "text-accent-text" : ""}`}
          {...props}
        >
          <LuSlidersHorizontal aria-hidden size={14} />
          Filter
        </button>
      )}
    >
      {() => <Fields filter={filter} onChange={onChange} />}
    </Popover>
  );
}

function Fields({ filter, onChange }: CalendarFiltersProps) {
  const { projects, labels } = useWorkspaceState();
  const ids = { project: useId(), label: useId(), priority: useId() };
  const set = (patch: Partial<CalendarFilter>) => onChange({ ...filter, ...patch });
  return (
    <div className="space-y-3 p-3 max-md:space-y-4 max-md:px-5 max-md:pb-4">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-bold max-md:text-lg">Filter</h2>
        <button
          type="button"
          className="header-button px-1.5 py-0.5"
          onClick={() => onChange(NO_FILTER)}
        >
          Reset
        </button>
      </div>
      <div>
        <label htmlFor={ids.project} className="field-label">
          Project
        </label>
        <select
          id={ids.project}
          className="text-field py-1.5 max-md:h-12 max-md:rounded-xl"
          value={filter.projectId}
          onChange={(event) => set({ projectId: event.target.value })}
        >
          <option value="">All projects</option>
          {projectOptions(projects).map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </select>
      </div>
      <div>
        <label htmlFor={ids.label} className="field-label">
          Label
        </label>
        <select
          id={ids.label}
          className="text-field py-1.5 max-md:h-12 max-md:rounded-xl"
          value={filter.labelId}
          onChange={(event) => set({ labelId: event.target.value })}
        >
          <option value="">All labels</option>
          {labels.map((label) => (
            <option key={label.id} value={label.id}>
              {label.name}
            </option>
          ))}
        </select>
      </div>
      <div>
        <label htmlFor={ids.priority} className="field-label">
          Priority
        </label>
        <select
          id={ids.priority}
          className="text-field py-1.5 max-md:h-12 max-md:rounded-xl"
          value={filter.priority}
          onChange={(event) => set({ priority: Number(event.target.value) })}
        >
          {PRIORITY_CHOICES.map((choice) => (
            <option key={choice.value} value={choice.value}>
              {choice.label}
            </option>
          ))}
        </select>
      </div>
      <label className="switch-row cursor-pointer">
        Show completed
        <input
          type="checkbox"
          role="switch"
          className="pref-switch small-switch"
          checked={filter.completed}
          aria-checked={filter.completed}
          onChange={(event) => set({ completed: event.target.checked })}
        />
      </label>
    </div>
  );
}
