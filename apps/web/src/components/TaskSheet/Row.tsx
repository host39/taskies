import type { ComponentPropsWithRef, ReactNode } from "react";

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

type RowButtonProps = ComponentPropsWithRef<"button"> & { icon: ReactNode };

/** A row that opens a picker when tapped anywhere, the icon included. */
export function RowButton({ icon, children, className, ...props }: RowButtonProps) {
  return (
    <button type="button" className={`sheet-row ${className ?? ""}`} {...props}>
      <span className="sheet-icon">{icon}</span>
      <span className="sheet-field">{children}</span>
    </button>
  );
}
