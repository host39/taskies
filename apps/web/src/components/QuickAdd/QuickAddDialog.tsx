import { Dialog } from "@web/components/Dialog/Dialog";
import { type Defaults, useUi } from "@web/components/Shell/ui";
import { useWorkspace } from "@web/workspace/hooks";
import { useRef, useState } from "react";

type QuickAddDialogProps = {
  defaults: Defaults | null;
  onClose: () => void;
};

/** Quick Add is a single field, saved with Enter. */
export function QuickAddDialog({ defaults, onClose }: QuickAddDialogProps) {
  return (
    <Dialog
      open={defaults !== null}
      onClose={onClose}
      label="Quick add"
      className="quick-add-dialog w-[min(36rem,calc(100%-2rem))]"
    >
      {defaults && <QuickAddInput defaults={defaults} onSaved={onClose} />}
    </Dialog>
  );
}

function QuickAddInput({ defaults, onSaved }: { defaults: Defaults; onSaved: () => void }) {
  const workspace = useWorkspace();
  const { run } = useUi();
  const [title, setTitle] = useState("");
  const saving = useRef(false);

  return (
    <form
      className="px-4 py-2.5"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!title.trim() || saving.current) return;
        const form = event.currentTarget;
        saving.current = true;
        const saved = await run(() => workspace.addTask({ title }, { context: defaults }));
        saving.current = false;
        if (saved && form.isConnected) onSaved();
      }}
    >
      <input
        data-autofocus
        aria-label="Task name"
        className="w-full bg-transparent text-base text-fg placeholder:text-muted focus-visible:outline-none"
        placeholder="Add a task…"
        value={title}
        maxLength={500}
        onChange={(event) => setTitle(event.target.value)}
      />
    </form>
  );
}
