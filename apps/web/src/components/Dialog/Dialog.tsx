import { type ReactNode, useEffect, useRef } from "react";

type DialogProps = {
  open: boolean;
  /** Called on Escape and a backdrop tap. */
  onClose: () => void;
  /** The dialog's accessible name. */
  label: string;
  className?: string;
  children: ReactNode;
};

/**
 * A modal `<dialog>`: the browser traps focus, makes the page behind inert, closes it on Escape,
 * and returns focus to where it was. The element marked `data-autofocus` gets focus on open.
 * Children mount only while open, so every opening starts fresh.
 */
export function Dialog({ open, onClose, label, className, children }: DialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pressed = useRef<EventTarget | null>(null);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (open && !element.open) {
      element.showModal();
      element.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    }
    if (!open && element.open) element.close();
  }, [open]);

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: a backdrop tap is the pointer shortcut; keyboards use Escape
    <dialog
      ref={dialog}
      aria-label={label}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        if (open) onClose();
      }}
      onClose={(event) => {
        // A close event can arrive after this dialog was already opened again.
        if (open && event.target === event.currentTarget && !event.currentTarget.open) onClose();
      }}
      onPointerDown={(event) => {
        pressed.current = event.target;
      }}
      onClick={(event) => {
        const tap = pressed.current === event.currentTarget && event.target === event.currentTarget;
        pressed.current = null;
        if (tap) onClose();
      }}
      className={`sheet ${className ?? ""}`}
    >
      {open ? children : null}
    </dialog>
  );
}
