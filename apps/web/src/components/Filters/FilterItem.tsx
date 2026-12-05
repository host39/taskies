import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { SavedFilter } from "@taskies/wasm";
import { ConfirmDialog } from "@web/components/Dialog/ConfirmDialog";
import { Menu } from "@web/components/Menu/Menu";
import { useUi } from "@web/components/Shell/ui";
import { filterPath } from "@web/routes/path";
import { colorHex } from "@web/views/colors";
import { dragId } from "@web/views/drag";
import { filterInput } from "@web/views/filters";
import { useWorkspace } from "@web/workspace/hooks";
import { useState } from "react";
import { LuFilter, LuGripVertical, LuPencil, LuStar, LuStarOff, LuTrash2 } from "react-icons/lu";
import { NavLink, useMatch, useNavigate } from "react-router-dom";

type FilterItemProps = {
  filter: SavedFilter;
  count: number;
};

/** A saved filter in the sidebar: drag to reorder; edit, favourite, or delete it. */
export function FilterItem({ filter, count }: FilterItemProps) {
  const workspace = useWorkspace();
  const { run, editFilter } = useUi();
  const navigate = useNavigate();
  const here = useMatch(filterPath(filter.id)) !== null;
  const [deleting, setDeleting] = useState(false);
  const sortable = useSortable({
    id: dragId("filter", filter.id),
    data: { type: "filter", id: filter.id, label: filter.name, favorite: filter.favorite },
  });

  const remove = async () => {
    setDeleting(false);
    if (here) navigate("/inbox");
    await run(() => workspace.deleteFilter(filter.id));
  };

  return (
    <li
      ref={sortable.setNodeRef}
      style={{
        transform: CSS.Translate.toString(sortable.transform),
        transition: sortable.transition,
      }}
      className={sortable.isDragging ? "opacity-40" : undefined}
    >
      <div className="group relative" {...sortable.listeners}>
        <button
          ref={sortable.setActivatorNodeRef}
          type="button"
          className="drag-handle absolute top-1.5 -left-3 w-3"
          {...sortable.attributes}
          aria-label={`Move filter ${filter.name}`}
        >
          <LuGripVertical aria-hidden size={14} />
        </button>
        <NavLink
          to={filterPath(filter.id)}
          className={({ isActive }) =>
            `nav-item pr-9 ${isActive ? "bg-active font-semibold text-accent-text" : "text-fg"}`
          }
        >
          <LuFilter aria-hidden size={16} style={{ color: colorHex(filter.color) }} />
          <span className="flex-1 truncate">{filter.name}</span>
          {filter.favorite && (
            <LuStar
              aria-label="Favourite"
              size={12}
              className="shrink-0 text-[#e6b800]"
              fill="currentColor"
            />
          )}
          {count > 0 && (
            <span className="nav-count">
              <span className="sr-only">, tasks: </span>
              {count}
            </span>
          )}
        </NavLink>
        <div className="absolute top-0.5 right-0.5 max-md:top-1/2 max-md:right-2 max-md:-translate-y-1/2">
          <Menu
            label={`Options for filter ${filter.name}`}
            className="md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100 md:aria-expanded:opacity-100"
            items={[
              { label: "Edit", icon: LuPencil, onSelect: () => editFilter({ id: filter.id }) },
              {
                label: filter.favorite ? "Remove from favourites" : "Add to favourites",
                icon: filter.favorite ? LuStarOff : LuStar,
                onSelect: () =>
                  run(() =>
                    workspace.updateFilter(
                      filter.id,
                      filterInput(filter, { favorite: !filter.favorite })
                    )
                  ),
              },
              { label: "Delete", icon: LuTrash2, danger: true, onSelect: () => setDeleting(true) },
            ]}
          />
        </div>
      </div>
      <ConfirmDialog
        open={deleting}
        title="Delete filter?"
        confirm="Delete"
        onConfirm={remove}
        onCancel={() => setDeleting(false)}
      >
        <p>
          <strong className="text-fg">{filter.name}</strong> will be deleted. Its tasks stay.
        </p>
      </ConfirmDialog>
    </li>
  );
}
