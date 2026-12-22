import { type Defaults, useUi } from "@web/components/Shell/ui";
import { LuPlus } from "react-icons/lu";

type AddTaskProps = {
  defaults: Defaults;
};

/** The row under a list that opens Quick Add with the list's defaults. */
export function AddTask({ defaults }: AddTaskProps) {
  const { quickAdd } = useUi();
  return (
    <button type="button" className="add-row" onClick={() => quickAdd(defaults)}>
      <LuPlus aria-hidden size={15} />
      Add Task
    </button>
  );
}
