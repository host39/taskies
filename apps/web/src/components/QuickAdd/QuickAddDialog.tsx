import { Dialog } from "@web/components/Dialog/Dialog";
import { type Defaults, useUi } from "@web/components/Shell/ui";
import { saveDraft, useDraft } from "@web/components/TaskEditor/draft";
import { TitleField } from "@web/components/TaskEditor/TitleField";
import { useWorkspace } from "@web/workspace/hooks";
import { useRef } from "react";
import { LuX } from "react-icons/lu";

type QuickAddDialogProps = {
  defaults: Defaults | null;
  onClose: () => void;
  panel?: boolean;
  onSaved?: (id: string) => void;
};

/** Quick Add is a single field, saved with Enter. List entry opens on the right. */
export function QuickAddDialog({ defaults, onClose, panel, onSaved }: QuickAddDialogProps) {
  return (
    <Dialog
      open={defaults !== null}
      onClose={onClose}
      label={panel ? "New task" : "Quick add"}
      className={panel ? "detail-sheet" : "quick-add-dialog w-[min(36rem,calc(100%-2rem))]"}
    >
      {panel && (
        <div className="flex items-center justify-between border-b border-line px-5 py-3">
          <h2 className="text-base font-semibold">New task</h2>
          <button
            type="button"
            className="icon-button"
            aria-label="Close new task"
            onClick={onClose}
          >
            <LuX aria-hidden size={18} />
          </button>
        </div>
      )}
      {defaults && <QuickAddInput defaults={defaults} onSaved={onSaved ?? onClose} panel={panel} />}
    </Dialog>
  );
}

function QuickAddInput({
  defaults,
  onSaved,
  panel,
}: {
  defaults: Defaults;
  onSaved: (id: string) => void;
  panel?: boolean;
}) {
  const workspace = useWorkspace();
  const { run } = useUi();
  const draft = useDraft(defaults);
  const saving = useRef(false);

  return (
    <form
      className={panel ? "px-5 py-5" : "px-4 py-2.5"}
      onSubmit={async (event) => {
        event.preventDefault();
        if (!draft.title || saving.current) return;
        const form = event.currentTarget;
        saving.current = true;
        let id: string | undefined;
        await run(async () => {
          id = (await saveDraft(workspace, draft)).id;
        });
        saving.current = false;
        if (id && form.isConnected) onSaved(id);
      }}
    >
      <TitleField
        size="large"
        placeholder="Add a task…"
        text={draft.text}
        tokens={draft.parsed.tokens}
        onChange={draft.edit}
        onIgnore={draft.ignore}
      />
      {panel && (
        <p className="mt-3 flex items-center gap-2 text-sm text-muted">
          <kbd className="kbd">Enter</kbd>
          Create task and open details
        </p>
      )}
    </form>
  );
}
