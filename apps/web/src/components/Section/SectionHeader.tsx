import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { Section } from "@taskies/wasm";
import { ConfirmDialog } from "@web/components/Dialog/ConfirmDialog";
import { Menu } from "@web/components/Menu/Menu";
import { toggleCollapsed } from "@web/components/Shell/collapsed";
import { useUi } from "@web/components/Shell/ui";
import { dragId } from "@web/views/drag";
import { useWorkspace } from "@web/workspace/hooks";
import { type FormEvent, useState } from "react";
import { LuChevronDown, LuGripVertical, LuPencil, LuTrash2 } from "react-icons/lu";

type SectionHeaderProps = {
  section: Section;
  /** Open tasks in the section. */
  count: number;
  /** All tasks the section holds, for the delete confirmation. */
  total: number;
  collapsed: boolean;
  /** The id of the section's task list, which the collapse toggle controls. */
  listId: string;
  headingId: string;
};

/** A section's heading: drag handle, collapse toggle, name, task count, and its menu. */
export function SectionHeader({
  section,
  count,
  total,
  collapsed,
  listId,
  headingId,
}: SectionHeaderProps) {
  const workspace = useWorkspace();
  const { run } = useUi();
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(section.name);
  const [deleting, setDeleting] = useState(false);
  const sortable = useSortable({
    id: dragId("section", section.id),
    data: { type: "section", id: section.id, projectId: section.projectId, label: section.name },
  });

  const rename = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!renaming) return;
    setRenaming(false);
    if (name.trim() && name.trim() !== section.name) {
      await run(() => workspace.renameSection(section.id, name.trim()));
    }
  };

  return (
    <>
      <div
        ref={sortable.setNodeRef}
        style={{
          transform: CSS.Translate.toString(sortable.transform),
          transition: sortable.transition,
        }}
        className={`group/section relative flex items-center gap-2 border-b border-line pt-3 pb-1.5 ${sortable.isDragging ? "opacity-40" : ""} ${sortable.isOver ? "border-accent" : ""}`}
        {...sortable.listeners}
      >
        <button
          ref={sortable.setActivatorNodeRef}
          type="button"
          className="drag-handle absolute bottom-2 -left-[44px]"
          {...sortable.attributes}
          aria-label={`Move section ${section.name}`}
        >
          <LuGripVertical aria-hidden size={16} />
        </button>
        <button
          type="button"
          className="absolute bottom-2 -left-[22px] inline-flex size-5 items-center justify-center rounded text-muted hover:bg-hover hover:text-fg"
          aria-expanded={!collapsed}
          aria-controls={listId}
          aria-label={`${collapsed ? "Expand" : "Collapse"} ${section.name}`}
          onClick={() => toggleCollapsed(`section:${section.id}`)}
        >
          <LuChevronDown
            aria-hidden
            size={16}
            className={`transition-transform ${collapsed ? "-rotate-90" : ""}`}
          />
        </button>
        {renaming ? (
          <form onSubmit={rename} className="flex-1">
            <input
              // biome-ignore lint/a11y/noAutofocus: the field appears because the user chose Rename
              autoFocus
              aria-label="Section name"
              className="text-field py-1 font-bold"
              value={name}
              maxLength={120}
              onFocus={(event) => event.target.select()}
              onChange={(event) => setName(event.target.value)}
              onBlur={() => rename()}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setName(section.name);
                  setRenaming(false);
                }
              }}
            />
          </form>
        ) : (
          <h2 id={headingId} className="flex min-w-0 flex-1 items-baseline gap-2 text-sm font-bold">
            <span className="truncate">{section.name}</span>
            <span className="text-xs font-normal text-muted">
              <span className="sr-only">, open tasks: </span>
              {count}
            </span>
          </h2>
        )}
        <Menu
          label={`Options for section ${section.name}`}
          className="md:opacity-0 md:group-hover/section:opacity-100 md:focus-visible:opacity-100 md:aria-expanded:opacity-100"
          items={[
            {
              label: "Rename",
              icon: LuPencil,
              onSelect: () => {
                setName(section.name);
                setRenaming(true);
              },
            },
            { label: "Delete", icon: LuTrash2, danger: true, onSelect: () => setDeleting(true) },
          ]}
        />
      </div>
      <ConfirmDialog
        open={deleting}
        title="Delete section?"
        confirm="Delete"
        onConfirm={() => {
          setDeleting(false);
          run(() => workspace.deleteSection(section.id));
        }}
        onCancel={() => setDeleting(false)}
      >
        <p>
          <strong className="text-fg">{section.name}</strong>
          {total === 0
            ? " will be deleted."
            : ` and its ${total === 1 ? "task" : `${total} tasks`} will be deleted.`}
        </p>
      </ConfirmDialog>
    </>
  );
}
