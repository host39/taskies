import type { Section } from "@taskies/wasm";
import { fieldLimits, orderBetween } from "@taskies/wasm";
import { useUi } from "@web/components/Shell/ui";
import { useRole } from "@web/sync/hooks";
import { maxInputCodeUnits } from "@web/views/fields";
import { useWorkspace } from "@web/workspace/hooks";
import { type FormEvent, useRef, useState } from "react";

type AddSectionProps = {
  projectId: string;
  /** Neighbours of the new section; it goes between them (both absent: at the end). */
  before?: Section;
  after?: Section;
  /** Shows only on hover or focus (the dividers between sections); touch screens leave it out. */
  subtle?: boolean;
};

/** "Add section": a divider that opens a name field. Enter saves, Escape cancels. */
export function AddSection({ projectId, before, after, subtle = false }: AddSectionProps) {
  const workspace = useWorkspace();
  const { run } = useUi();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const saving = useRef(false);
  const role = useRole(projectId);
  if (role === "viewer") return null;

  const save = async (event?: FormEvent) => {
    event?.preventDefault();
    if (saving.current) return;
    if (!name.trim()) {
      setOpen(false);
      return;
    }
    saving.current = true;
    const saved = await run(async () => {
      const section = await workspace.addSection(projectId, name.trim());
      if (after)
        await workspace.reorderSection(section.id, orderBetween(before?.order, after.order));
    });
    saving.current = false;
    if (saved) {
      setName("");
      setOpen(false);
    }
  };

  if (open) {
    return (
      <form onSubmit={save} className="my-3 flex flex-wrap items-center gap-2 max-md:justify-end">
        <input
          // biome-ignore lint/a11y/noAutofocus: the field appears because the user asked to add a section
          autoFocus
          aria-label="Section name"
          placeholder="Name this section"
          className="text-field min-w-0 flex-1 font-semibold max-md:basis-full"
          value={name}
          maxLength={maxInputCodeUnits(fieldLimits().title)}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              setName("");
              setOpen(false);
            }
          }}
        />
        <button type="submit" className="primary-button" disabled={!name.trim()}>
          Add Section
        </button>
        <button
          type="button"
          className="secondary-button"
          onClick={() => {
            setName("");
            setOpen(false);
          }}
        >
          Cancel
        </button>
      </form>
    );
  }
  return (
    <button
      type="button"
      data-subtle={subtle || undefined}
      className={`section-divider ${subtle ? "opacity-0 hover:opacity-100 focus-visible:opacity-100" : ""}`}
      onClick={() => setOpen(true)}
    >
      Add Section
    </button>
  );
}
