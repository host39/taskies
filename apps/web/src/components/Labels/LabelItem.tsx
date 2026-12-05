import type { Label } from "@taskies/wasm";
import { ConfirmDialog } from "@web/components/Dialog/ConfirmDialog";
import { Menu } from "@web/components/Menu/Menu";
import { ColorDialog } from "@web/components/Pickers/ColorDialog";
import { useUi } from "@web/components/Shell/ui";
import { labelPath } from "@web/routes/path";
import { colorHex } from "@web/views/colors";
import { useWorkspace } from "@web/workspace/hooks";
import { type FormEvent, useState } from "react";
import { LuPalette, LuPencil, LuTag, LuTrash2 } from "react-icons/lu";
import { NavLink, useMatch, useNavigate } from "react-router-dom";

type LabelItemProps = {
  label: Label;
  count: number;
};

/** A label in the sidebar, with a menu to rename, recolour, or delete it. */
export function LabelItem({ label, count }: LabelItemProps) {
  const workspace = useWorkspace();
  const { run } = useUi();
  const navigate = useNavigate();
  const here = useMatch(labelPath(label.id)) !== null;
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(label.name);
  const [dialog, setDialog] = useState<"color" | "delete" | null>(null);

  const rename = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!renaming) return;
    setRenaming(false);
    if (name.trim() && name.trim() !== label.name) {
      if (!(await run(() => workspace.renameLabel(label.id, name.trim())))) setName(label.name);
    }
  };

  const remove = async () => {
    setDialog(null);
    if (here) navigate("/inbox");
    await run(() => workspace.deleteLabel(label.id));
  };

  return (
    <li className="group relative">
      {renaming ? (
        <form onSubmit={rename} className="px-1">
          <input
            // biome-ignore lint/a11y/noAutofocus: the field appears because the user chose Rename
            autoFocus
            aria-label="Label name"
            className="text-field py-1.5"
            value={name}
            maxLength={60}
            onFocus={(event) => event.target.select()}
            onChange={(event) => setName(event.target.value)}
            onBlur={() => rename()}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                setName(label.name);
                setRenaming(false);
              }
            }}
          />
        </form>
      ) : (
        <>
          <NavLink
            to={labelPath(label.id)}
            className={({ isActive }) =>
              `nav-item pr-9 ${isActive ? "bg-active font-semibold text-accent-text" : "text-fg"}`
            }
          >
            <LuTag aria-hidden size={16} style={{ color: colorHex(label.color) }} />
            <span className="flex-1 truncate">{label.name}</span>
            {count > 0 && (
              <span className="nav-count">
                <span className="sr-only">, open tasks: </span>
                {count}
              </span>
            )}
          </NavLink>
          <div className="absolute top-0.5 right-0.5 max-md:top-1/2 max-md:right-2 max-md:-translate-y-1/2">
            <Menu
              label={`Options for label ${label.name}`}
              className="md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100 md:aria-expanded:opacity-100"
              items={[
                {
                  label: "Rename",
                  icon: LuPencil,
                  onSelect: () => {
                    setName(label.name);
                    setRenaming(true);
                  },
                },
                { label: "Change colour", icon: LuPalette, onSelect: () => setDialog("color") },
                {
                  label: "Delete",
                  icon: LuTrash2,
                  danger: true,
                  onSelect: () => setDialog("delete"),
                },
              ]}
            />
          </div>
        </>
      )}
      <ColorDialog
        open={dialog === "color"}
        title={`Colour for ${label.name}`}
        value={label.color}
        onPick={(color) => run(() => workspace.recolorLabel(label.id, color))}
        onClose={() => setDialog(null)}
      />
      <ConfirmDialog
        open={dialog === "delete"}
        title="Delete label?"
        confirm="Delete"
        onConfirm={remove}
        onCancel={() => setDialog(null)}
      >
        <p>
          <strong className="text-fg">{label.name}</strong> will be removed from every task that has
          it. The tasks stay.
        </p>
      </ConfirmDialog>
    </li>
  );
}
