import { fieldLimits } from "@taskies/wasm";
import { useUi } from "@web/components/Shell/ui";
import { labelPath } from "@web/routes/path";
import { maxInputCodeUnits } from "@web/views/fields";
import { useWorkspace } from "@web/workspace/hooks";
import { type FormEvent, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";

/** The inline name field for a new label: one word; Enter saves, Escape cancels. */
export function AddLabel({ onDone }: { onDone: () => void }) {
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
      id = (await workspace.addLabel(name.trim())).id;
    });
    saving.current = false;
    if (saved) {
      onDone();
      navigate(labelPath(id));
    }
  };

  return (
    <form onSubmit={save} className="px-1 pt-1">
      <input
        // biome-ignore lint/a11y/noAutofocus: the field appears because the user asked to add a label
        autoFocus
        aria-label="Label name"
        placeholder="Label name"
        className="text-field py-1.5"
        value={name}
        maxLength={maxInputCodeUnits(fieldLimits().title)}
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
