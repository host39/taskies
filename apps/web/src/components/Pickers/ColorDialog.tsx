import { Dialog } from "@web/components/Dialog/Dialog";
import { COLORS, DEFAULT_COLOR } from "@web/views/colors";
import { LuCheck } from "react-icons/lu";

type ColorDialogProps = {
  open: boolean;
  /** The dialog's title ("Colour for Work"). */
  title: string;
  /** The current colour name; empty for the default. */
  value: string;
  onPick: (color: string) => void;
  onClose: () => void;
};

const CHOICES = [{ name: "", label: "Default", hex: DEFAULT_COLOR }, ...COLORS];

/** The colour palette for a project or label: picking a colour saves it and closes. */
export function ColorDialog({ open, title, value, onPick, onClose }: ColorDialogProps) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      label={title}
      className="md:w-[min(24rem,calc(100vw-2rem))]"
    >
      <div className="space-y-3 p-5">
        <h2 className="text-base font-bold">{title}</h2>
        <div className="grid grid-cols-2 gap-1">
          {CHOICES.map((color) => {
            const checked = color.name === value;
            return (
              <button
                key={color.name || "default"}
                type="button"
                aria-pressed={checked}
                data-autofocus={checked || undefined}
                className={`flex items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-sm hover:bg-hover ${checked ? "bg-active font-semibold" : ""}`}
                onClick={() => {
                  onPick(color.name);
                  onClose();
                }}
              >
                <span
                  aria-hidden
                  className="size-3 shrink-0 rounded-full"
                  style={{ background: color.hex }}
                />
                <span className="flex-1">{color.label}</span>
                {checked && <LuCheck aria-hidden size={14} className="text-accent-text" />}
              </button>
            );
          })}
        </div>
        <div className="flex justify-end pt-1">
          <button type="button" className="secondary-button" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </Dialog>
  );
}
