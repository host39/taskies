import { Dialog } from "@web/components/Dialog/Dialog";
import type { ReactNode } from "react";

type ConfirmDialogProps = {
  open: boolean;
  title: string;
  children: ReactNode;
  /** The confirm button's label ("Delete"). */
  confirm: string;
  confirmDisabled?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
};

/** A destructive confirmation. Cancel has focus first, so Enter never confirms by accident. */
export function ConfirmDialog({
  open,
  title,
  children,
  confirm,
  confirmDisabled,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  return (
    <Dialog
      open={open}
      onClose={onCancel}
      label={title}
      className="md:w-[min(26rem,calc(100vw-2rem))]"
    >
      <div className="space-y-3 p-5">
        <h2 className="text-base font-bold">{title}</h2>
        <div className="text-sm text-muted">{children}</div>
        <div className="sheet-actions pt-2">
          <button type="button" className="secondary-button" onClick={onCancel} data-autofocus>
            Cancel
          </button>
          <button
            type="button"
            className="primary-button"
            onClick={onConfirm}
            disabled={confirmDisabled}
          >
            {confirm}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
