import { useEffect, useId, useRef, useState } from "react";
import { LuEllipsis, LuPencil, LuTrash2 } from "react-icons/lu";

type ProjectMenuProps = {
  name: string;
  onRename: () => void;
  onDelete: () => void;
};

/** The "..." menu of a project: Rename and Delete. Arrow keys move, Escape closes. */
export function ProjectMenu({ name, onRename, onDelete }: ProjectMenuProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  const choose = (action: () => void) => {
    setOpen(false);
    action();
  };

  return (
    <div ref={root} className="relative">
      <button
        ref={button}
        type="button"
        className={`icon-button size-7 ${open ? "opacity-100" : "opacity-100 md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100"}`}
        aria-label={`Options for ${name}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        <LuEllipsis aria-hidden size={16} />
      </button>
      {open && (
        <div
          id={menuId}
          role="menu"
          aria-label={`${name} options`}
          className="menu"
          onKeyDown={(event) => {
            const items = [
              ...(root.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? []),
            ];
            const at = items.indexOf(document.activeElement as HTMLElement);
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setOpen(false);
              button.current?.focus();
            } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const step = event.key === "ArrowDown" ? 1 : -1;
              items[(at + step + items.length) % items.length]?.focus();
            } else if (event.key === "Tab") {
              setOpen(false);
            }
          }}
        >
          <button
            type="button"
            role="menuitem"
            className="menu-item"
            onClick={() => choose(onRename)}
          >
            <LuPencil aria-hidden size={14} className="text-muted" />
            Rename
          </button>
          <button
            type="button"
            role="menuitem"
            className="menu-item text-overdue"
            onClick={() => choose(onDelete)}
          >
            <LuTrash2 aria-hidden size={14} />
            Delete
          </button>
        </div>
      )}
    </div>
  );
}
