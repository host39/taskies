import type { ComponentPropsWithRef, ReactNode } from "react";
import { LuChevronRight } from "react-icons/lu";

type RowProps = {
  /** The 24px icon (or the checkbox) in the left column. */
  icon: ReactNode;
  children: ReactNode;
  className?: string;
};

/** A row of the phone sheet that holds its own controls: the icon, then the field. */
export function Row({ icon, children, className }: RowProps) {
  return (
    <div className={`sheet-row ${className ?? ""}`}>
      <span className="sheet-icon">{icon}</span>
      <div className="sheet-field">{children}</div>
    </div>
  );
}

type RowButtonProps = ComponentPropsWithRef<"button"> & { icon: ReactNode; fieldLabel?: string };

/** A row that opens a picker when tapped anywhere, the icon included. */
export function RowButton({ icon, children, className, fieldLabel, ...props }: RowButtonProps) {
  return (
    <button type="button" className={`sheet-row ${className ?? ""}`} {...props}>
      <span className="sheet-icon">{icon}</span>
      {fieldLabel && (
        <span aria-hidden className="task-panel-field-label">
          {fieldLabel}
        </span>
      )}
      <span className="sheet-field">{children}</span>
      {fieldLabel && <LuChevronRight aria-hidden className="task-panel-chevron" size={16} />}
    </button>
  );
}
