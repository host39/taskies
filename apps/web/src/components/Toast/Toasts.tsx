import { type Notice, useUi } from "@web/components/Shell/ui";
import { TOAST_MS, toastLabel } from "@web/components/Toast/toast";
import { useWorkspace, useWorkspaceState } from "@web/workspace/hooks";
import { useEffect } from "react";
import { LuX } from "react-icons/lu";

type ToastsProps = {
  /**
   * An error the shell caught (a rule the domain rejected) or a notice with an action, shown with
   * the store's errors.
   */
  error: Notice | null;
  onDismissError: () => void;
};

/** The undo toast and the error toast, at the bottom of the screen. */
export function Toasts({ error, onDismissError }: ToastsProps) {
  const workspace = useWorkspace();
  const { undo, error: saveError } = useWorkspaceState();
  const { run } = useUi();
  const label = toastLabel(undo);
  const shown: Notice | null = saveError ? { text: saveError } : error;
  const dismiss = () => {
    workspace.dismissError();
    onDismissError();
  };

  useEffect(() => {
    if (!label) return;
    const timer = setTimeout(() => workspace.dismissUndo(), TOAST_MS);
    return () => clearTimeout(timer);
  }, [label, workspace]);

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-[calc(5.5rem+var(--safe-bottom))] z-50 flex flex-col items-center gap-2 px-4 md:bottom-4">
      <div aria-live="polite" className="contents">
        {label && (
          <div className="toast">
            <span className="flex-1">{label}</span>
            <button
              type="button"
              className="font-semibold text-accent hover:underline pointer-coarse:-my-3 pointer-coarse:min-h-11 pointer-coarse:px-2"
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
              className="-mr-1 inline-flex items-center justify-center rounded p-1 opacity-70 hover:opacity-100 pointer-coarse:-my-3 pointer-coarse:size-11"
              onClick={() => workspace.dismissUndo()}
            >
              <LuX aria-hidden size={14} />
            </button>
          </div>
        )}
      </div>
      {shown && (
        <div role="alert" className="toast md:max-w-md">
          <span className="flex-1 text-overdue">{shown.text}</span>
          {shown.action && (
            <button
              type="button"
              className="shrink-0 font-semibold text-accent hover:underline pointer-coarse:-my-3 pointer-coarse:min-h-11 pointer-coarse:px-2"
              onClick={() => {
                dismiss();
                shown.action?.onSelect();
              }}
            >
              {shown.action.label}
            </button>
          )}
          <button
            type="button"
            aria-label="Dismiss error"
            className="-mr-1 inline-flex items-center justify-center rounded p-1 opacity-70 hover:opacity-100 pointer-coarse:-my-3 pointer-coarse:size-11"
            onClick={dismiss}
          >
            <LuX aria-hidden size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
