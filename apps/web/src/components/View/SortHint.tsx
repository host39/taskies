import { LuUndo2 } from "react-icons/lu";

type SortHintProps = {
  /** "Sorted by due date, drag is off". */
  text: string;
  onManual: () => void;
};

/** The note a manual list shows while it is sorted or grouped, with the way back. */
export function SortHint({ text, onManual }: SortHintProps) {
  return (
    <p className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md bg-hover px-3 py-1.5 text-xs text-muted">
      <span className="flex-1">{text}</span>
      <button
        type="button"
        className="inline-flex items-center gap-1 font-semibold text-accent-text hover:underline"
        onClick={onManual}
      >
        <LuUndo2 aria-hidden size={12} />
        Back to manual order
      </button>
    </p>
  );
}
