import { Dialog } from "@web/components/Dialog/Dialog";
import { CALENDAR_SHORTCUTS, isMac, keyText, ROW_SHORTCUTS, SHORTCUTS } from "@web/shortcuts";
import { LuX } from "react-icons/lu";

type ShortcutsDialogProps = {
  open: boolean;
  onClose: () => void;
};

/** The keyboard shortcuts, drawn from the same list that binds them. */
export function ShortcutsDialog({ open, onClose }: ShortcutsDialogProps) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      label="Keyboard Shortcuts"
      className="md:w-[min(49rem,calc(100vw-2rem))]"
    >
      <div className="flex items-center justify-between border-b border-line px-5 py-3">
        <h2 className="text-base font-bold">Keyboard Shortcuts</h2>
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
      <div className="grid grid-cols-1 gap-5 p-5 md:grid-cols-2">
        <ShortcutList
          title="General"
          shortcuts={[...SHORTCUTS, { keys: ["Esc"], label: "Close Dialog or Panel" }]}
        />
        <div className="space-y-5">
          <ShortcutList title="Tasks and Boards" shortcuts={ROW_SHORTCUTS} />
          <ShortcutList title="Calendar" shortcuts={CALENDAR_SHORTCUTS} />
        </div>
      </div>
    </Dialog>
  );
}

function ShortcutList({
  title,
  shortcuts,
}: {
  title: string;
  shortcuts: readonly { label: string; keys: string[] }[];
}) {
  const mac = isMac();
  return (
    <section>
      <h3 className="mb-1 text-sm font-semibold text-muted">{title}</h3>
      <dl className="divide-y divide-line">
        {shortcuts.map(({ label, keys }) => (
          <div key={label} className="flex items-center justify-between gap-3 py-2">
            <dt className="text-sm text-fg">{label}</dt>
            <dd className="flex shrink-0 items-center gap-1 text-xs text-muted">
              {keys.map((key, index) => (
                <span key={key} className="flex items-center gap-1">
                  {index > 0 && <span>then</span>}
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
