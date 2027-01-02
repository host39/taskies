import { fieldLimits } from "@taskies/wasm";
import { useUi } from "@web/components/Shell/ui";
import { projectPath } from "@web/routes/path";
import { useProjectAccounts } from "@web/sync/hooks";
import { maxInputCodeUnits } from "@web/views/fields";
import { useWorkspace } from "@web/workspace/hooks";
import { type FocusEvent, type FormEvent, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";

type AddProjectProps = {
  /** The new project's parent, for "Add sub-project". */
  parentId?: string;
  /** Nesting level in the sidebar, for the indentation. */
  depth?: number;
  onDone: () => void;
};

/**
 * The inline name field for a new project: Enter saves, Escape or an empty blur cancels. With
 * sync accounts, a top-level project also picks its account (the default from settings).
 */
export function AddProject({ parentId, depth = 0, onDone }: AddProjectProps) {
  const workspace = useWorkspace();
  // A project made in a CalDAV account gets a new task list there (`docs/sync.md`, "CalDAV").
  const accounts = useProjectAccounts();
  const { run } = useUi();
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [account, setAccount] = useState(() => workspace.settings().defaultAccount ?? "");
  const saving = useRef(false);
  const pick = !parentId && accounts.length > 0;

  /** Leaving the form saves; moving between its fields does not. */
  const leave = (event: FocusEvent<HTMLElement>) => {
    const form = event.currentTarget.closest("form");
    if (!form?.contains(event.relatedTarget as Node | null)) save();
  };

  const save = async (event?: FormEvent) => {
    event?.preventDefault();
    if (saving.current) return;
    if (!name.trim()) {
      onDone();
      return;
    }
    saving.current = true;
    let id = "";
    const saved = await run(async () => {
      id = (await workspace.addProject({ name: name.trim(), parentId, account })).id;
    });
    saving.current = false;
    if (saved) {
      onDone();
      navigate(projectPath(id));
    }
  };

  return (
    <form onSubmit={save} className="px-1 pt-1" style={{ paddingLeft: 4 + depth * 16 }}>
      <input
        // biome-ignore lint/a11y/noAutofocus: the field appears because the user asked to add a project
        autoFocus
        aria-label={parentId ? "Sub-project name" : "Project name"}
        placeholder={parentId ? "Sub-project name" : "Project name"}
        className="text-field py-1.5"
        value={name}
        maxLength={maxInputCodeUnits(fieldLimits().title)}
        onChange={(event) => setName(event.target.value)}
        onBlur={leave}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onDone();
          }
        }}
      />
      {pick && (
        <select
          aria-label="Account"
          className="text-field mt-1 py-1"
          value={account}
          onChange={(event) => setAccount(event.target.value)}
          onBlur={leave}
        >
          <option value="">This device only</option>
          {accounts.map((option) => (
            <option key={option.id} value={option.id}>
              {option.name}
            </option>
          ))}
        </select>
      )}
    </form>
  );
}
