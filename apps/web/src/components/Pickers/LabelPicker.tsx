import { Popover, type TriggerProps } from "@web/components/Popover/Popover";
import { useUi } from "@web/components/Shell/ui";
import { colorHex } from "@web/views/colors";
import { pickLabels, searchLabels } from "@web/views/labels";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { type ReactNode, useId, useState } from "react";
import { LuPlus, LuTag } from "react-icons/lu";

type LabelPickerProps = {
  /** The chosen label ids. */
  selected: string[];
  onChange: (ids: string[]) => void;
};

type PickerProps = LabelPickerProps & {
  /** Draws another button that opens the list (the phone sheet's row); a chip otherwise. */
  trigger?: (props: TriggerProps) => ReactNode;
};

/** The labels button: a searchable list of checkboxes, and "Create" for a new name. */
export function LabelPicker({ selected, onChange, trigger }: PickerProps) {
  const { labels } = useWorkspaceState();
  const chosen = pickLabels(labels, selected);
  const text =
    chosen.length === 0
      ? "Labels"
      : chosen.length <= 2
        ? chosen.map((label) => label.name).join(", ")
        : `${chosen.length} labels`;

  return (
    <Popover
      label="Labels"
      align="start"
      className="w-64"
      trigger={
        trigger ??
        ((props) => (
          <button
            type="button"
            className="chip max-w-56"
            aria-label={chosen.length ? `Labels: ${text}` : "Labels"}
            {...props}
          >
            <LuTag aria-hidden size={14} className="text-muted" />
            <span className="truncate">{text}</span>
          </button>
        ))
      }
    >
      {() => <Choices selected={selected} onChange={onChange} />}
    </Popover>
  );
}

function Choices({ selected, onChange }: LabelPickerProps) {
  const workspace = useWorkspace();
  const { labels } = useWorkspaceState();
  const { run } = useUi();
  const [query, setQuery] = useState("");
  const listId = useId();
  const { found, create } = searchLabels(labels, query);

  const toggle = (id: string) =>
    onChange(selected.includes(id) ? selected.filter((item) => item !== id) : [...selected, id]);

  const add = async () => {
    let id = "";
    const saved = await run(async () => {
      id = (await workspace.addLabel(query.trim())).id;
    });
    if (saved) {
      onChange([...selected, id]);
      setQuery("");
    }
  };

  return (
    <div className="flex flex-col">
      <div className="border-b border-line p-2 max-md:px-5 max-md:pb-3">
        <input
          aria-label="Search or create a label"
          aria-controls={listId}
          placeholder="Type a label"
          className="text-field py-1.5"
          value={query}
          maxLength={60}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            const only = found.length === 1 ? found[0] : undefined;
            if (create) add();
            else if (only) toggle(only.id);
          }}
        />
      </div>
      <ul
        id={listId}
        aria-label="Labels"
        className="max-h-60 overflow-y-auto py-1 max-md:max-h-[50dvh]"
      >
        {found.map((label) => (
          <li key={label.id}>
            <label className="menu-item cursor-pointer">
              <LuTag aria-hidden size={14} style={{ color: colorHex(label.color) }} />
              <span className="flex-1 truncate">{label.name}</span>
              <input
                type="checkbox"
                className="size-4 shrink-0 accent-[var(--accent)] max-md:size-5"
                checked={selected.includes(label.id)}
                onChange={() => toggle(label.id)}
              />
            </label>
          </li>
        ))}
        {found.length === 0 && !create && (
          <li className="px-3 py-2 text-sm text-muted max-md:px-6 max-md:text-base">
            No labels yet. Type a name to add one.
          </li>
        )}
      </ul>
      {create && (
        <button type="button" className="menu-item border-t border-line py-2" onClick={add}>
          <LuPlus aria-hidden size={14} className="text-accent-text" />
          <span className="truncate">
            Create label <strong>{query.trim()}</strong>
          </span>
        </button>
      )}
    </div>
  );
}
