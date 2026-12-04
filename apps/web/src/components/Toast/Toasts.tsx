import { useUi } from "@web/components/Shell/ui";
import { TOAST_MS, toastLabel } from "@web/components/Toast/toast";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useEffect } from "react";
import { LuX } from "react-icons/lu";

type ToastsProps = {
  /** An error the shell caught (a rule the domain rejected), shown with the store's errors. */
  error: string | null;
  onDismissError: () => void;
};

/** The undo toast and the error toast, at the bottom of the screen. */
export function Toasts({ error, onDismissError }: ToastsProps) {
  const workspace = useWorkspace();
  const { undo, error: saveError } = useWorkspaceState();
  const { run } = useUi();
  const label = toastLabel(undo);
  const shown = saveError ?? error;

  useEffect(() => {
    if (!label) return;
    const timer = setTimeout(() => workspace.dismissUndo(), TOAST_MS);
    return () => clearTimeout(timer);
  }, [label, workspace]);

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-4 z-50 flex flex-col items-center gap-2 px-4">
      <div aria-live="polite" className="contents">
        {label && (
          <div className="toast">
            <span>{label}</span>
            <button
              type="button"
              className="font-semibold text-accent hover:underline"
              onClick={() =>
                run(async () => {
                  await workspace.undo();
                  workspace.dismissUndo();
                })
              }
            >
              Undo
            </button>
            <button
              type="button"
              aria-label="Dismiss"
              className="-mr-1 rounded p-1 opacity-70 hover:opacity-100"
              onClick={() => workspace.dismissUndo()}
            >
              <LuX aria-hidden size={14} />
            </button>
          </div>
        )}
      </div>
      {shown && (
        <div role="alert" className="toast max-w-md">
          <span className="text-overdue">{shown}</span>
          <button
            type="button"
            aria-label="Dismiss error"
            className="-mr-1 rounded p-1 opacity-70 hover:opacity-100"
            onClick={() => {
              workspace.dismissError();
              onDismissError();
            }}
          >
            <LuX aria-hidden size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
