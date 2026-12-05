import type { Defaults } from "@web/components/Shell/ui";
import { TaskEditor } from "@web/components/TaskEditor/TaskEditor";
import { useState } from "react";
import { LuPlus } from "react-icons/lu";

type AddTaskProps = {
  defaults: Defaults;
};

/**
 * "Add task" at the bottom of a list; expands into the inline editor and stays open for more. Touch
 * screens hide the button: the floating add button takes its place there.
 */
export function AddTask({ defaults }: AddTaskProps) {
  const [open, setOpen] = useState(false);

  if (open) {
    return (
      <div className="py-2">
        <TaskEditor defaults={defaults} onCancel={() => setOpen(false)} />
      </div>
    );
  }
  return (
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
  );
}
