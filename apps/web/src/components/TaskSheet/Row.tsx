import type { ComponentPropsWithRef, ReactNode } from "react";

type RowProps = {
  /** The 24px icon (or the checkbox) in the left column. */
  icon: ReactNode;
  children: ReactNode;
  className?: string;
};

/** A row of the task panel that holds its own controls: the icon, then the field. */
export function Row({ icon, children, className }: RowProps) {
  return (
    <div className={`sheet-row ${className ?? ""}`}>
      <span className="sheet-icon">{icon}</span>
      <div className="sheet-field">{children}</div>
    </div>
  );
}

type RowButtonProps = ComponentPropsWithRef<"button"> & {
  icon: ReactNode;
  /** The field's name at the left of its value; the button's own label names it for readers. */
  fieldLabel?: string;
};

/** A row that opens a picker when tapped anywhere, the icon included. */
export function RowButton({ icon, children, className, fieldLabel, ...props }: RowButtonProps) {
  return (
    <button type="button" className={`sheet-row ${className ?? ""}`} {...props}>
      <span className="sheet-icon">{icon}</span>
      {fieldLabel && (
        <span aria-hidden className="sheet-label">
          {fieldLabel}
        </span>
      )}
      <span className="sheet-field">{children}</span>
    </button>
  );
}
