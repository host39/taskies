import { Dialog } from "@web/components/Dialog/Dialog";
import type { Defaults } from "@web/components/Shell/ui";
import { TaskEditor } from "@web/components/TaskEditor/TaskEditor";

type QuickAddDialogProps = {
  defaults: Defaults | null;
  onClose: () => void;
};

/** A new task over the page: type its title with the quick-add syntax and press Enter. */
export function QuickAddDialog({ defaults, onClose }: QuickAddDialogProps) {
  return (
    <Dialog
      open={defaults !== null}
      onClose={onClose}
      label="Quick Add"
      className="quick-add-dialog"
    >
      {defaults && <TaskEditor defaults={defaults} onCancel={onClose} onSaved={onClose} />}
    </Dialog>
  );
}
