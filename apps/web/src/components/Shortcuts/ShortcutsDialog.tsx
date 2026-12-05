import { Dialog } from "@web/components/Dialog/Dialog";
import { CALENDAR_SHORTCUTS, isMac, keyText, ROW_SHORTCUTS, SHORTCUTS } from "@web/shortcuts";
import { LuX } from "react-icons/lu";

type ShortcutsDialogProps = {
  open: boolean;
  onClose: () => void;
};

/** The keyboard shortcuts, drawn from the same list that binds them. */
export function ShortcutsDialog({ open, onClose }: ShortcutsDialogProps) {
  const mac = isMac();
  return (
    <Dialog
      open={open}
      onClose={onClose}
      label="Keyboard shortcuts"
      className="md:w-[min(26rem,calc(100vw-2rem))]"
    >
      <div className="flex items-center justify-between border-b border-line px-5 py-3">
        <h2 className="text-base font-bold">Keyboard shortcuts</h2>
        <button
          type="button"
          className="icon-button"
          aria-label="Close"
          onClick={onClose}
          data-autofocus
        >
          <LuX aria-hidden size={18} />
        </button>
      </div>
      <dl className="divide-y divide-line px-5 py-2">
        {[
          ...SHORTCUTS,
          { action: "escape", keys: ["Esc"], label: "Close a dialog or panel" },
          ...ROW_SHORTCUTS.map((shortcut) => ({ ...shortcut, action: shortcut.label })),
          ...CALENDAR_SHORTCUTS.map((shortcut) => ({ ...shortcut, action: shortcut.label })),
        ].map((shortcut) => (
          <div key={shortcut.action} className="flex items-center justify-between gap-4 py-2.5">
            <dt className="text-sm text-fg">{shortcut.label}</dt>
            <dd className="flex items-center gap-1 text-xs text-muted">
              {shortcut.keys.map((key, index) => (
                <span key={key} className="flex items-center gap-1">
                  {index > 0 && <span>then</span>}
                  <kbd className="kbd">{keyText(key, mac)}</kbd>
                </span>
              ))}
            </dd>
          </div>
        ))}
      </dl>
    </Dialog>
  );
}
