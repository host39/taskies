import { Dialog } from "@web/components/Dialog/Dialog";
import { isMac, keyText, SHORTCUTS, type Shortcut } from "@web/shortcuts";
import { LuKeyboard, LuX } from "react-icons/lu";

type ShortcutsDialogProps = {
  open: boolean;
  onClose: () => void;
};

/** The keyboard shortcuts in four groups. */
export function ShortcutsDialog({ open, onClose }: ShortcutsDialogProps) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      label="Keyboard Shortcuts"
      className="md:w-[min(51rem,calc(100vw-2rem))]"
    >
      <div className="flex items-center gap-2.5 border-b border-line px-5 py-3">
        <LuKeyboard aria-hidden size={18} />
        <h2 className="flex-1 text-base font-bold">Keyboard Shortcuts</h2>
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
      <div className="gap-8 p-5 md:columns-2">
        {SHORTCUTS.map((group) => (
          <ShortcutList key={group.title} {...group} />
        ))}
      </div>
    </Dialog>
  );
}

function ShortcutList({ title, shortcuts }: { title: string; shortcuts: readonly Shortcut[] }) {
  const mac = isMac();
  return (
    <section className="mb-6 break-inside-avoid">
      <h3 className="border-b border-line pb-1.5 text-xs font-semibold text-muted">{title}</h3>
      <dl className="divide-y divide-line">
        {shortcuts.map(({ label, keys, either }) => (
          <div key={label} className="flex min-h-8 items-center justify-between gap-3 py-1">
            <dt className="text-sm text-fg">{label}</dt>
            <dd className="flex shrink-0 items-center gap-1 text-xs text-muted">
              {keys.map((key, index) => (
                <span key={key} className="flex items-center gap-1">
                  {index > 0 && <span className="sr-only">{either ? "or" : "then"}</span>}
                  <kbd className="kbd">{keyText(key, mac)}</kbd>
                </span>
              ))}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
