import { QuickAddDialog } from "@web/components/QuickAdd/QuickAddDialog";
import { type Defaults, useUi } from "@web/components/Shell/ui";
import { useState } from "react";
import { LuPlus } from "react-icons/lu";

type AddTaskProps = {
  defaults: Defaults;
};

/**
 * "Add task" at the bottom of a list opens the creation panel. Touch
 * screens hide the button: the floating add button takes its place there.
 */
export function AddTask({ defaults }: AddTaskProps) {
  const [open, setOpen] = useState(false);

  const { openTask } = useUi();
  return (
    <>
      <button
        type="button"
        className="group flex w-full items-center gap-3 rounded-md py-2 text-left text-sm text-muted hover:text-accent-text pointer-coarse:hidden"
        onClick={() => setOpen(true)}
      >
        <span className="inline-flex size-[18px] items-center justify-center rounded-full text-accent transition-colors group-hover:bg-accent group-hover:text-accent-fg">
          <LuPlus aria-hidden size={16} />
        </span>
        Add task
      </button>
      {open && (
        <QuickAddDialog
          defaults={defaults}
          panel
          onClose={() => setOpen(false)}
          onSaved={(id) => {
            setOpen(false);
            openTask(id);
          }}
        />
      )}
    </>
  );
}
