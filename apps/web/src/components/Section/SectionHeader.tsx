import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { Section } from "@taskies/wasm";
import { fieldLimits } from "@taskies/wasm";
import { Menu } from "@web/components/Menu/Menu";
import { useRename } from "@web/components/Rename/useRename";
import { toggleCollapsed } from "@web/components/Shell/collapsed";
import { useUi } from "@web/components/Shell/ui";
import { GroupHeading } from "@web/components/View/GroupHeading";
import { useRole } from "@web/sync/hooks";
import { dragId } from "@web/views/drag";
import { maxInputCodeUnits } from "@web/views/fields";
import { useWorkspace } from "@web/workspace/hooks";
import { LuGripVertical, LuPencil, LuTrash2 } from "react-icons/lu";

type SectionHeaderProps = {
  section: Section;
  /** Open tasks in the section. */
  count: number;
  collapsed: boolean;
  /** The id of the section's task list, which the collapse toggle controls. */
  listId: string;
  headingId: string;
};

/** A section's heading: drag handle, collapse toggle, name, task count, and its menu. */
export function SectionHeader({
  section,
  count,
  collapsed,
  listId,
  headingId,
}: SectionHeaderProps) {
  const workspace = useWorkspace();
  const { run, deleteRecords } = useUi();
  const rename = useRename(section.name, (name) =>
    run(() => workspace.renameSection(section.id, name))
  );
  const viewOnly = useRole(section.projectId) === "viewer";
  const sortable = useSortable({
    disabled: { draggable: viewOnly },
    id: dragId("section", section.id),
    data: { type: "section", id: section.id, projectId: section.projectId, label: section.name },
  });

  const menu = !viewOnly && (
    <Menu
      label={`Options for section ${section.name}`}
      className="pointer-fine:opacity-0 pointer-fine:group-hover/section:opacity-100 pointer-fine:focus-visible:opacity-100 pointer-fine:aria-expanded:opacity-100"
      items={[
        {
          label: "Rename",
          icon: LuPencil,
          onSelect: rename.start,
        },
        {
          label: "Delete",
          icon: LuTrash2,
          danger: true,
          onSelect: () => deleteRecords({ kind: "section", id: section.id }),
        },
      ]}
    />
  );

  return (
    <div
      ref={sortable.setNodeRef}
      style={{
        transform: CSS.Translate.toString(sortable.transform),
        transition: sortable.transition,
      }}
      className={`group/section relative flex items-center ${sortable.isDragging ? "opacity-40" : ""} ${sortable.isOver ? "outline-2 outline-accent" : ""}`}
      {...sortable.listeners}
    >
      {!viewOnly && (
        <button
          ref={sortable.setActivatorNodeRef}
          type="button"
          className="drag-handle absolute top-3.5 -left-6"
          {...sortable.attributes}
          aria-label={`Move section ${section.name}`}
        >
          <LuGripVertical aria-hidden size={16} />
        </button>
      )}
      {rename.editing ? (
        <form onSubmit={rename.submit} className="flex-1">
          <input
            // biome-ignore lint/a11y/noAutofocus: the field appears because the user chose Rename
            autoFocus
            aria-label="Section name"
            className="text-field py-1 font-bold"
            maxLength={maxInputCodeUnits(fieldLimits().title)}
            {...rename.input}
          />
        </form>
      ) : (
        <div className="min-w-0 flex-1">
          <GroupHeading
            id={headingId}
            title={section.name}
            count={count}
            counted="open tasks"
            collapsed={collapsed}
            onToggle={() => toggleCollapsed(`section:${section.id}`)}
            controls={listId}
          >
            {menu}
          </GroupHeading>
        </div>
      )}
    </div>
  );
}
