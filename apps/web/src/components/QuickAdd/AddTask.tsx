import type { Defaults } from "@web/components/Shell/ui";
import { NewTaskSheet } from "@web/components/TaskSheet/TaskSheet";
import { useState } from "react";
import { LuPlus } from "react-icons/lu";

type AddTaskProps = {
  defaults: Defaults;
};

/** Opens the full creation form with this list's defaults. */
export function AddTask({ defaults }: AddTaskProps) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <button
        type="button"
        className="group flex w-full items-center gap-3 rounded-md py-2 text-left text-sm text-muted hover:text-accent-text pointer-coarse:min-h-11"
        onClick={() => setOpen(true)}
      >
        <span className="inline-flex size-[18px] items-center justify-center rounded-full text-accent transition-colors group-hover:bg-accent group-hover:text-accent-fg">
          <LuPlus aria-hidden size={16} />
        </span>
        Add Task
      </button>
      {open && <NewTaskSheet defaults={defaults} onClose={() => setOpen(false)} />}
    </>
  );
}
