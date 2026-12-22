import { type Defaults, useUi } from "@web/components/Shell/ui";
import { useRole } from "@web/sync/hooks";
import { LuPlus } from "react-icons/lu";

type AddTaskProps = {
  defaults: Defaults;
};

/** The row under a list that opens Quick Add with the list's defaults; none in a read-only one. */
export function AddTask({ defaults }: AddTaskProps) {
  const { quickAdd } = useUi();
  if (useRole(defaults.projectId) === "viewer") return null;
  return (
    <button type="button" className="add-row" onClick={() => quickAdd(defaults)}>
      <LuPlus aria-hidden size={15} />
      Add Task
    </button>
  );
}
