import { useUi } from "@web/components/Shell/ui";
import { projectPath } from "@web/routes/path";
import { useWorkspace } from "@web/workspace/hooks";
import { type FormEvent, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";

type AddProjectProps = {
  onDone: () => void;
};

/** The inline name field for a new project: Enter saves, Escape or an empty blur cancels. */
export function AddProject({ onDone }: AddProjectProps) {
  const workspace = useWorkspace();
  const { run } = useUi();
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const saving = useRef(false);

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
      id = (await workspace.addProject(name.trim())).id;
    });
    saving.current = false;
    if (saved) {
      onDone();
      navigate(projectPath(id));
    }
  };

  return (
    <form onSubmit={save} className="px-1 pt-1">
      <input
        // biome-ignore lint/a11y/noAutofocus: the field appears because the user asked to add a project
        autoFocus
        aria-label="Project name"
        placeholder="Project name"
        className="text-field py-1.5"
        value={name}
        maxLength={120}
        onChange={(event) => setName(event.target.value)}
        onBlur={() => save()}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onDone();
          }
        }}
      />
    </form>
  );
}
