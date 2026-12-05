import { Dialog } from "@web/components/Dialog/Dialog";
import type { Defaults } from "@web/components/Shell/ui";
import { TaskEditor } from "@web/components/TaskEditor/TaskEditor";

type QuickAddDialogProps = {
  /** The new task's defaults while open; `null` when closed. */
  defaults: Defaults | null;
  onClose: () => void;
};

/** Quick add (`q`): a task from anywhere, saved with Enter. */
export function QuickAddDialog({ defaults, onClose }: QuickAddDialogProps) {
  return (
    <Dialog
      open={defaults !== null}
      onClose={onClose}
      label="Quick add"
      className="md:mt-[12vh] md:w-[min(34rem,calc(100vw-2rem))]"
    >
      {defaults && (
        <TaskEditor defaults={defaults} onCancel={onClose} onSaved={onClose} pickProject />
      )}
    </Dialog>
  );
}
